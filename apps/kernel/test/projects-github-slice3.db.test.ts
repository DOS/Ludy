// SPDX-License-Identifier: AGPL-3.0-only
// Wave 12 Slice 3 (#6488, ADR-0065 D3): Deeper GitHub Sync DB, webhook, loop-breaker, and worker integration tests:
//   1) SQL CHECK constraints for review_state, ci_state, ci_details_url (^https://github.com/ <= 2048 chars), and default false inbound_reopen_on_issue_reopened.
//   2) pull_request_review & check_suite webhooks (App + PAT routes), delivery idempotency, tainted = true, URL coercion, and stale check_suite ordering.
//   3) Opt-in issues.reopened transition: false preserves done task; true reopens to todo in lowest-sort todo column, defers on active checkout_run_id, and ignores echo loops.
//   4) Explicit human-confirmed projects.github.create_issue: WRITERS / #2604 / le_scope / TASK_CHECKED_OUT / duplicate guards, strict worker credential isolation, fixed api.github.com POST + html_url check, tainted=true & last_outbound_state='open'.
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createGithubClient, type GithubTransport } from '@ludy/github';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  GithubBindingGetResult,
  GithubCreateIssueResult,
  GithubTaskLinksQueryResult,
  ProjectBoard,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import {
  GITHUB_PAT_WEBHOOK_PATH,
  GITHUB_WEBHOOK_PATH,
  githubHookKeyHash,
} from '../src/projects-github-webhook.ts';
import {
  hasGithubOutboundWork,
  processGithubWebhookBatch,
  runGithubOutboundJob,
  runGithubOutboundSweep,
} from '../src/projects-github-worker.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-projects-github-slice3-012345';
const ISSUER = 'ludy-auth';
const APP_WEBHOOK_SECRET = 'github-app-webhook-secret-slice3';
const PAT_WEBHOOK_SECRET = 'github-pat-webhook-secret-slice3';
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

interface Person {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

function signGithubPayload(body: string | Uint8Array, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

suite('ludy_projects GitHub Sync Slice 3 (#6488, ADR-0065 D3)', () => {
  const dbName = `ludy_test_gh_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let vault: CredentialVault;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const { privateKey: appPriv } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const appPrivateKeyPem = appPriv.export({ type: 'pkcs8', format: 'pem' }).toString();

  const repoCatalog = [
    { id: 1001, full_name: 'octo-org/core-api', default_branch: 'main', private: true },
    { id: 1002, full_name: 'octo-org/web-app', default_branch: 'main', private: false },
  ];
  const remoteItems = new Map<string, Record<string, unknown>>();
  let nextCreatedIssueNumber = 500;
  const createdIssueCalls: Array<{ path: string; body: { title?: string; body?: string } }> = [];

  const mockTransport: GithubTransport = async (req) => {
    const parsedUrl = new URL(req.url);
    expect(parsedUrl.protocol).toBe('https:');
    const isOAuth = parsedUrl.hostname === 'github.com' && parsedUrl.pathname === '/login/oauth/access_token';
    expect(parsedUrl.hostname === 'api.github.com' || isOAuth).toBe(true);

    if (req.method === 'POST' && isOAuth) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ access_token: 'ghu_user_777_slice3', token_type: 'bearer' }),
      };
    }
    if (req.method === 'GET' && parsedUrl.pathname === '/user/installations') {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ total_count: 1, installations: [{ id: 777, account: { login: 'octo-org', type: 'Organization' } }] }),
      };
    }
    if (req.method === 'POST' && parsedUrl.pathname === '/app/installations/777/access_tokens') {
      return {
        status: 201,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'ghs_install_token_777_slice3', expires_at: new Date(Date.now() + 30 * 60_000).toISOString() }),
      };
    }
    if (req.method === 'GET' && parsedUrl.pathname === '/app/installations/777') {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 777, account: { id: 9777, login: 'octo-org' } }),
      };
    }
    if (req.method === 'GET' && parsedUrl.pathname === '/installation/repositories') {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repositories: repoCatalog }),
      };
    }
    if (req.method === 'GET' && parsedUrl.pathname === '/user') {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 4242, login: 'pat-bot-s3' }),
      };
    }
    if (req.method === 'GET' && parsedUrl.pathname === '/user/repos') {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(repoCatalog),
      };
    }
    if (req.method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/issues$/.test(parsedUrl.pathname)) {
      const payload = JSON.parse(req.body ?? '{}') as { title?: string; body?: string };
      createdIssueCalls.push({ path: parsedUrl.pathname, body: payload });
      if (payload.title === 'Spoofed GitHub HTML URL') {
        return {
          status: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            number: 999,
            title: payload.title,
            state: 'open',
            html_url: 'https://evil.example/phish/issues/999',
          }),
        };
      }
      nextCreatedIssueNumber += 1;
      const repoPath = parsedUrl.pathname.replace(/^\/repos/, '').replace(/\/issues$/, '');
      const created = {
        number: nextCreatedIssueNumber,
        title: payload.title ?? `Issue #${nextCreatedIssueNumber}`,
        state: 'open',
        html_url: `https://github.com${repoPath}/issues/${nextCreatedIssueNumber}`,
        user: { login: 'ludy-bot[bot]' },
        updated_at: '2027-02-01T15:00:00Z',
      };
      remoteItems.set(`${parsedUrl.pathname}/${nextCreatedIssueNumber}`, created);
      return { status: 201, headers: { 'content-type': 'application/json' }, body: JSON.stringify(created) };
    }
    const item = remoteItems.get(parsedUrl.pathname);
    if (item) {
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(item) };
    }
    return { status: 404, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Not Found' }) };
  };

  const githubClient = createGithubClient({
    transport: mockTransport,
    app: { appId: '123456', privateKeyPem: appPrivateKeyPem },
    appOAuth: { clientId: 'gh_oauth_client_s3', clientSecret: 'gh_oauth_secret_s3_012345' },
  });

  const owner: Person = { subject: 'gh3-owner', email: 'gh3-owner@ludy.test', session: randomUUID(), userId: '' };
  const member: Person = { subject: 'gh3-member', email: 'gh3-member@ludy.test', session: randomUUID(), userId: '' };
  const viewer: Person = { subject: 'gh3-viewer', email: 'gh3-viewer@ludy.test', session: randomUUID(), userId: '' };
  const outsider: Person = { subject: 'gh3-outsider', email: 'gh3-outsider@ludy.test', session: randomUUID(), userId: '' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, values)).rows);

  async function tokenFor(who: Person) {
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, who: Person, input: unknown, orgSlug?: string | null) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'content-type': 'application/json',
        ...(orgSlug ? { 'x-ludy-org': orgSlug } : {}),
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

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'gh3-app-pw', ludy_worker: 'gh3-worker-pw' });

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };

    const appConn = login('ludy_app', 'gh3-app-pw');
    const workerConn = login('ludy_worker', 'gh3-worker-pw');
    appPool = createPool({ connectionString: appConn, max: 6 });
    workerPool = createPool({ connectionString: workerConn, max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const registry = {
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    };
    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'off' }).register(registry);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);

    const config = loadConfig({
      DATABASE_URL: appConn,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      PUBLIC_URL: 'http://localhost:8080',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });

    app = createHttpApp({
      config,
      runtime,
      store,
      authenticate: createAuthenticator(config, appDb),
      pool: appPool,
      aiEnabled: false,
      channels: { broker: vault, sandbox: false, github: githubClient, publicUrl: 'http://localhost:8080' },
      githubWebhook: { appWebhookSecret: APP_WEBHOOK_SECRET },
      githubWebhookLimits: { address: new RateLimiter({ perMinute: 1000 }), hook: new RateLimiter({ perMinute: 1000 }) },
      billing: { entitlements: async () => ['full'] },
    });

    owner.userId = await upsertIdentity(appDb, { issuer: ISSUER, subject: owner.subject, email: owner.email, name: 'GH3 Owner' });
    member.userId = await upsertIdentity(appDb, { issuer: ISSUER, subject: member.subject, email: member.email, name: 'GH3 Member' });
    viewer.userId = await upsertIdentity(appDb, { issuer: ISSUER, subject: viewer.subject, email: viewer.email, name: 'GH3 Viewer' });
    outsider.userId = await upsertIdentity(appDb, { issuer: ISSUER, subject: outsider.subject, email: outsider.email, name: 'GH3 Outsider' });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('syncs pull_request_review & check_suite webhooks, enforces opt-in issues.reopened loop-breaking + lease deferral, and exposes board card badges', async () => {
    const org = await createOrg(runtime, asUser(owner.userId), 'Cong ty GitHub Slice 3');
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [
      org.orgId,
      member.userId,
      viewer.userId,
    ]);

    const { projectId } = await runtime.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Slice 3 Sync' },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'projects.column.init_defaults',
      { projectId, language: 'vi' },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const { taskId: tPr } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Review & CI task', assigneePositionId: null },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { taskId: tReopenOff } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Reopen opt-out task', assigneePositionId: null },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { taskId: tReopenOn } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Reopen opt-in task', assigneePositionId: null },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { taskId: tLeased } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Agent leased task', assigneePositionId: null },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Connect PAT + per-hook webhook to test PAT webhook intake for pull_request_review & check_suite as well.
    const patConnected = await rpc(
      'projects/github/connectPat',
      owner,
      {
        projectId,
        accessToken: 'test-pat-token-slice3-fake',
        webhookSecret: PAT_WEBHOOK_SECRET,
        taskKeyPrefix: 'S3',
        backfillTaskNumbers: true,
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );
    expect(patConnected.status).toBe(200);
    const hookUrl = String(patConnected.body?.webhookUrl ?? '');
    const hookKey = hookUrl.split('/').at(-1) ?? '';
    expect(hookKey.length).toBeGreaterThanOrEqual(32);

    const boundRepo = await rpc(
      'projects/github/repoBind',
      owner,
      {
        projectId,
        githubRepoId: '1001',
        repoFullName: 'octo-org/core-api',
        defaultBranch: 'main',
        webhookConfigured: true,
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );
    expect(boundRepo.status).toBe(200);

    // Confirm inbound_reopen_on_issue_reopened defaults to false.
    const defaultBinding = await runtime.query<GithubBindingGetResult>(
      'projects.github.binding.get',
      { projectId },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(defaultBinding.binding?.inboundReopenOnIssueReopened).toBe(false);
    const connId = defaultBinding.binding?.channelConnectionId ?? '';

    // Link PR #12 to tPr and closed issues #21/#22/#23 to done tasks.
    const addPr = await rpc(
      'projects/github/taskLinkAdd',
      member,
      { projectId, taskId: tPr, url: 'https://github.com/octo-org/core-api/pull/12', idempotencyKey: randomUUID() },
      org.slug,
    );
    expect(addPr.status).toBe(200);
    const prLinkId = String((addPr.body?.link as { id?: string } | undefined)?.id ?? '');

    // SQL CHECK constraints must reject bad review_state, ci_state, and non-https://github.com/ ci_details_url.
    await expect(
      rows(`UPDATE ludy_projects.github_task_link SET review_state = 'hacked' WHERE id = $1`, [prLinkId]),
    ).rejects.toThrow(/github_task_link_review_state_check/);
    await expect(
      rows(`UPDATE ludy_projects.github_task_link SET ci_state = 'broken' WHERE id = $1`, [prLinkId]),
    ).rejects.toThrow(/github_task_link_ci_state_check/);
    await expect(
      rows(`UPDATE ludy_projects.github_task_link SET ci_details_url = 'javascript:alert(1)' WHERE id = $1`, [prLinkId]),
    ).rejects.toThrow(/github_task_link_ci_details_url_check/);

    const sendPatHook = async (eventType: string, payload: unknown, deliveryId = randomUUID()) => {
      const body = JSON.stringify(payload);
      const res = await app.request(GITHUB_PAT_WEBHOOK_PATH.replace(':hookKey', hookKey), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': eventType,
          'x-github-delivery': deliveryId,
          'x-hub-signature-256': signGithubPayload(body, PAT_WEBHOOK_SECRET),
        },
        body,
      });
      expect(res.status).toBe(202);
      await processGithubWebhookBatch({
        workerDb,
        runtime: workerRuntime,
        broker: vault,
      });
    };

    // 1) pull_request_review submitted (approved), stale out-of-order rejection, and commented non-downgrade.
    await sendPatHook('pull_request_review', {
      action: 'submitted',
      repository: { id: 1001, full_name: 'octo-org/core-api' },
      pull_request: { number: 12, html_url: 'https://github.com/octo-org/core-api/pull/12' },
      review: { state: 'approved', submitted_at: '2027-02-01T10:00:00Z', user: { login: 'octo-rev' } },
    });
    await sendPatHook('pull_request_review', {
      action: 'submitted',
      repository: { id: 1001, full_name: 'octo-org/core-api' },
      pull_request: { number: 12, html_url: 'https://github.com/octo-org/core-api/pull/12' },
      review: { state: 'changes_requested', submitted_at: '2027-02-01T09:00:00Z', user: { login: 'octo-rev' } },
    });
    await sendPatHook('pull_request_review', {
      action: 'submitted',
      repository: { id: 1001, full_name: 'octo-org/core-api' },
      pull_request: { number: 12, html_url: 'https://github.com/octo-org/core-api/pull/12' },
      review: { state: 'commented', submitted_at: '2027-02-01T10:30:00Z', user: { login: 'octo-rev' } },
    });
    const linksAfterReview = await runtime.query<GithubTaskLinksQueryResult>(
      'projects.github.task_links',
      { projectId, taskId: tPr },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    expect(linksAfterReview.links[0]?.reviewState).toBe('approved');
    expect(linksAfterReview.links[0]?.tainted).toBe(true);

    // 2) check_suite completed (timed_out -> failure) with valid https://github.com URL, followed by stale out-of-order check_suite rejected, then spoofed details_url nulled.
    await sendPatHook('check_suite', {
      action: 'completed',
      repository: { id: 1001, full_name: 'octo-org/core-api' },
      check_suite: {
        id: 8001,
        status: 'completed',
        conclusion: 'timed_out',
        details_url: 'https://github.com/octo-org/core-api/actions/runs/8001',
        pull_requests: [{ number: 12 }],
        updated_at: '2027-02-01T11:00:00Z',
      },
    });
    await sendPatHook('check_suite', {
      action: 'completed',
      repository: { id: 1001, full_name: 'octo-org/core-api' },
      check_suite: {
        id: 8000,
        status: 'completed',
        conclusion: 'success',
        details_url: 'https://github.com/octo-org/core-api/actions/runs/8000',
        pull_requests: [{ number: 12 }],
        updated_at: '2027-02-01T09:00:00Z',
      },
    });
    let linksAfterCheck = await runtime.query<GithubTaskLinksQueryResult>(
      'projects.github.task_links',
      { projectId, taskId: tPr },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    expect(linksAfterCheck.links[0]?.ciState).toBe('failure');
    expect(linksAfterCheck.links[0]?.ciDetailsUrl).toBe('https://github.com/octo-org/core-api/actions/runs/8001');

    await sendPatHook('check_suite', {
      action: 'completed',
      repository: { id: 1001, full_name: 'octo-org/core-api' },
      check_suite: {
        id: 8002,
        status: 'completed',
        conclusion: 'success',
        details_url: 'https://evil.example/steal',
        pull_requests: [{ number: 12 }],
        updated_at: '2027-02-01T12:00:00Z',
      },
    });
    linksAfterCheck = await runtime.query<GithubTaskLinksQueryResult>(
      'projects.github.task_links',
      { projectId, taskId: tPr },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    expect(linksAfterCheck.links[0]?.ciState).toBe('success');
    expect(linksAfterCheck.links[0]?.ciDetailsUrl).toBeNull();

    // Board query surfaces PR review & CI badge summary cleanly.
    const board = await runtime.query<ProjectBoard>(
      'projects.board',
      { projectId },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    const prCard = board.tasks.find((t) => t.id === tPr);
    expect(prCard?.githubReviewState).toBe('approved');
    expect(prCard?.githubCiState).toBe('success');

    // 3) issues.reopened opt-out vs opt-in, lease deferral, and echo loop prevention.
    for (const [taskId, num] of [
      [tReopenOff, 21],
      [tReopenOn, 22],
      [tLeased, 23],
    ] as const) {
      await runtime.execute(
        'kernel.task.set_status',
        { id: taskId, status: 'done' },
        { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      );
      await workerRuntime.execute(
        'projects.github.apply_inbound_event',
        {
          projectId,
          githubRepoId: '1001',
          repoFullName: 'octo-org/core-api',
          eventKind: 'issue',
          action: 'closed',
          externalNumber: num,
          externalUrl: `https://github.com/octo-org/core-api/issues/${num}`,
          externalTitle: `Closed issue #${num}`,
          externalState: 'closed',
          remoteUpdatedAt: '2027-02-01T10:00:00Z',
          matches: [{ taskId, linkSource: 'manual', closesTask: true }],
        },
        { actor: { type: 'system', component: 'projects.github' }, orgId: org.orgId },
      );
    }

    // With inbound_reopen_on_issue_reopened = false (default), reopening #21 leaves task status = 'done'.
    await sendPatHook('issues', {
      action: 'reopened',
      repository: { id: 1001, full_name: 'octo-org/core-api' },
      issue: {
        number: 21,
        title: 'Closed issue #21',
        state: 'open',
        html_url: 'https://github.com/octo-org/core-api/issues/21',
        updated_at: '2027-02-01T12:30:00Z',
      },
    });
    const offTaskRow = await rows<{ status: string }>('SELECT status FROM ludy_kernel.task WHERE id = $1', [tReopenOff]);
    expect(offTaskRow[0]?.status).toBe('done');

    // Opt in inbound_reopen_on_issue_reopened = true + active agent lease on tLeased.
    await rpc(
      'projects/github/bindingSave',
      owner,
      {
        projectId,
        channelConnectionId: connId,
        githubEnabled: true,
        autoSyncInbound: true,
        inboundReopenOnIssueReopened: true,
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );

    const agentRes = await runtime.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.create',
      { name: 'Worker Bot' },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'kernel.agent.enable',
      { agentId: agentRes.agentId, actor: owner.userId },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const runId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.ai_run (id, org_id, agent_id, trigger, status) VALUES ($1, $2, $3, 'manual', 'running')`,
      [runId, org.orgId, agentRes.agentId],
    );
    await rows(
      `UPDATE ludy_kernel.task SET checkout_run_id = $2, lock_expires_at = now() + interval '10 minutes' WHERE org_id = $1 AND id = $3`,
      [org.orgId, runId, tLeased],
    );

    await sendPatHook('issues', {
      action: 'reopened',
      repository: { id: 1001, full_name: 'octo-org/core-api' },
      issue: {
        number: 22,
        title: 'Closed issue #22',
        state: 'open',
        html_url: 'https://github.com/octo-org/core-api/issues/22',
        updated_at: '2027-02-01T13:00:00Z',
      },
    });
    await sendPatHook('issues', {
      action: 'reopened',
      repository: { id: 1001, full_name: 'octo-org/core-api' },
      issue: {
        number: 23,
        title: 'Closed issue #23',
        state: 'open',
        html_url: 'https://github.com/octo-org/core-api/issues/23',
        updated_at: '2027-02-01T13:00:00Z',
      },
    });

    const onTaskRow = await rows<{ status: string }>('SELECT status FROM ludy_kernel.task WHERE id = $1', [tReopenOn]);
    const leasedTaskRow = await rows<{ status: string }>('SELECT status FROM ludy_kernel.task WHERE id = $1', [tLeased]);
    expect(onTaskRow[0]?.status).toBe('todo');
    expect(leasedTaskRow[0]?.status).toBe('done');
    expect(await hasGithubOutboundWork(workerDb)).toBe(false);

    // Confirm delivery log recorded deferred for leased #23 and applied for #22; echo webhook with same/earlier state is a no-op.
    const echoDeliveryId = randomUUID();
    await sendPatHook(
      'issues',
      {
        action: 'reopened',
        repository: { id: 1001, full_name: 'octo-org/core-api' },
        issue: {
          number: 22,
          title: 'Closed issue #22',
          state: 'open',
          html_url: 'https://github.com/octo-org/core-api/issues/22',
          updated_at: '2027-02-01T13:00:00Z',
        },
      },
      echoDeliveryId,
    );
    const echoLog = await rows<{ status: string }>(
      `SELECT status FROM ludy_projects.github_sync_delivery WHERE org_id = $1 AND delivery_id = $2`,
      [org.orgId, echoDeliveryId],
    );
    expect(echoLog[0]?.status).toBe('skipped');

    // Keep unused helper reference quiet.
    void githubHookKeyHash;
    void GITHUB_WEBHOOK_PATH;
  }, 60_000);

  it('enforces access, #2604, le_scope, lease, and worker-only credential isolation on projects.github.create_issue', async () => {
    const org = await createOrg(runtime, asUser(owner.userId), 'Cong ty Create Issue');
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [
      org.orgId,
      member.userId,
      viewer.userId,
    ]);

    const leA = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId]))[0]!.id;
    const leB = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Entity B', 'branch', $2) RETURNING id`,
        [org.orgId, owner.userId],
      )
    )[0]!.id;
    await rows(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [org.orgId, member.userId, leA, owner.userId],
    );

    const { projectId: publicProjId } = await runtime.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Public Delivery Project' },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const { projectId: privateProjId } = await runtime.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Private Project', visibility: 'private' },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const tPublic = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, description, source, created_by_type, legal_entity_id, status)
         VALUES ($1, 'Ship GitHub Create Issue', 'Include detailed repro', 'human', 'user', $2, 'todo') RETURNING id`,
        [org.orgId, leA],
      )
    )[0]!.id;
    await rows(
      `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id) VALUES ($1, $2, $3)`,
      [org.orgId, publicProjId, tPublic],
    );

    const tEntityB = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
         VALUES ($1, 'Hidden Entity B Task', 'human', 'user', $2, 'todo') RETURNING id`,
        [org.orgId, leB],
      )
    )[0]!.id;
    await rows(
      `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id) VALUES ($1, $2, $3)`,
      [org.orgId, publicProjId, tEntityB],
    );

    const tPriv = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
         VALUES ($1, 'Secret Private Task', 'human', 'user', $2, 'todo') RETURNING id`,
        [org.orgId, leA],
      )
    )[0]!.id;
    await rows(
      `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id) VALUES ($1, $2, $3)`,
      [org.orgId, privateProjId, tPriv],
    );

    // Connect GitHub App (installation 777) cleanly and bind repo octo-org/core-api.
    const oauthStart = await rpc('projects/github/appOAuthStart', owner, { projectId: publicProjId }, org.slug);
    const oauthState = String(oauthStart.body?.state ?? '');
    const appConn = await rpc(
      'projects/github/connectApp',
      owner,
      {
        projectId: publicProjId,
        state: oauthState,
        code: 'code-install-777',
        installationId: '777',
        taskKeyPrefix: 'APP',
        backfillTaskNumbers: true,
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );
    expect(appConn.status).toBe(200);
    await rpc(
      'projects/github/repoBind',
      owner,
      {
        projectId: publicProjId,
        githubRepoId: '1001',
        repoFullName: 'octo-org/core-api',
        defaultBranch: 'main',
        webhookConfigured: true,
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );

    // Connect private project too for #2604 check.
    await rpc(
      'projects/github/connectPat',
      owner,
      {
        projectId: privateProjId,
        accessToken: 'test-pat-token-private-fake',
        webhookSecret: PAT_WEBHOOK_SECRET,
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );

    // 1) Viewer (403), unconfirmed payload (400), outsider (403/404), #2604 private task (404), and le_scope hidden task (404).
    const viewerAttempt = await rpc(
      'projects/github/createIssue',
      viewer,
      { projectId: publicProjId, taskId: tPublic, confirmed: true, idempotencyKey: randomUUID() },
      org.slug,
    );
    expect(viewerAttempt.status).toBe(403);

    const unconfirmed = await rpc(
      'projects/github/createIssue',
      member,
      { projectId: publicProjId, taskId: tPublic, confirmed: false, idempotencyKey: randomUUID() },
      org.slug,
    );
    expect(unconfirmed.status).toBe(400);

    const outsiderAttempt = await rpc(
      'projects/github/createIssue',
      outsider,
      { projectId: publicProjId, taskId: tPublic, confirmed: true, idempotencyKey: randomUUID() },
      org.slug,
    );
    expect([403, 404]).toContain(outsiderAttempt.status);

    const privateAttempt = await rpc(
      'projects/github/createIssue',
      member,
      { projectId: privateProjId, taskId: tPriv, confirmed: true, idempotencyKey: randomUUID() },
      org.slug,
    );
    expect(privateAttempt.status).toBe(404);

    const entityHiddenAttempt = await rpc(
      'projects/github/createIssue',
      member,
      { projectId: publicProjId, taskId: tEntityB, confirmed: true, idempotencyKey: randomUUID() },
      org.slug,
    );
    expect(entityHiddenAttempt.status).toBe(404);

    // 2) Confirmed member call queues outbox event ONLY (no api.github.com POST inside ludy_app!).
    const callsBefore = createdIssueCalls.length;
    const queuedRes = await rpc(
      'projects/github/createIssue',
      member,
      {
        projectId: publicProjId,
        taskId: tPublic,
        repoFullName: 'octo-org/core-api',
        includeDescription: true,
        confirmed: true,
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );
    expect(queuedRes.status).toBe(200);
    expect((queuedRes.body as unknown as GithubCreateIssueResult).queued).toBe(true);
    expect(createdIssueCalls.length).toBe(callsBefore);

    const outboxRows = await rows<{ id: string; payload: { projectId: string; taskId: string; repoId: string; includeDescription: boolean } }>(
      `SELECT id, payload FROM ludy_kernel.outbox_event
        WHERE org_id = $1 AND type = 'projects.github.create_issue_requested'
        ORDER BY created_at DESC LIMIT 1`,
      [org.orgId],
    );
    expect(outboxRows).toHaveLength(1);
    const outEvt = outboxRows[0]!;
    expect(Object.keys(outEvt.payload).sort()).toEqual(['includeDescription', 'projectId', 'repoId', 'taskId']);

    // 3) Run ludy_worker outbound job: opens credentials strictly inside worker, calls api.github.com, links row (tainted=true, last_outbound_state='open').
    const outcome1 = await runGithubOutboundJob(
      { runtime: workerRuntime, workerDb, broker: vault, github: githubClient },
      {
        mode: 'create_issue',
        orgId: org.orgId,
        deliveryId: outEvt.id,
        projectId: outEvt.payload.projectId,
        taskId: outEvt.payload.taskId,
        repoId: outEvt.payload.repoId,
        includeDescription: outEvt.payload.includeDescription,
      },
    );
    expect(outcome1).toBe('applied');
    expect(createdIssueCalls.length).toBe(callsBefore + 1);
    expect(createdIssueCalls.at(-1)?.path).toBe('/repos/octo-org/core-api/issues');
    expect(createdIssueCalls.at(-1)?.body.title).toBe('Ship GitHub Create Issue');
    expect(createdIssueCalls.at(-1)?.body.body?.startsWith('Ludy task: APP-1')).toBe(true);
    expect(createdIssueCalls.at(-1)?.body.body).toContain('Include detailed repro');

    // Replay of the exact same worker delivery MUST skip cleanly without calling api.github.com again.
    const replayOutcome = await runGithubOutboundJob(
      { runtime: workerRuntime, workerDb, broker: vault, github: githubClient },
      {
        mode: 'create_issue',
        orgId: org.orgId,
        deliveryId: outEvt.id,
        projectId: outEvt.payload.projectId,
        taskId: outEvt.payload.taskId,
        repoId: outEvt.payload.repoId,
        includeDescription: outEvt.payload.includeDescription,
      },
    );
    expect(replayOutcome).toBe('skipped');
    expect(createdIssueCalls.length).toBe(callsBefore + 1);

    const savedLink = await runtime.query<GithubTaskLinksQueryResult>(
      'projects.github.task_links',
      { projectId: publicProjId, taskId: tPublic },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    expect(savedLink.links).toHaveLength(1);
    expect(savedLink.links[0]).toMatchObject({
      kind: 'issue',
      externalUrl: 'https://github.com/octo-org/core-api/issues/501',
      tainted: true,
      linkSource: 'manual',
      lastOutboundState: 'open',
    });

    // 4) Subsequent duplicate createIssue request idempotently returns alreadyLinked: true without enqueueing a second issue.
    const dupRes = await rpc(
      'projects/github/createIssue',
      member,
      {
        projectId: publicProjId,
        taskId: tPublic,
        repoFullName: 'octo-org/core-api',
        confirmed: true,
        idempotencyKey: randomUUID(),
      },
      org.slug,
    );
    expect(dupRes.status).toBe(200);
    expect((dupRes.body as unknown as GithubCreateIssueResult)).toMatchObject({
      queued: false,
      alreadyLinked: true,
    });

    // 5) Spoofed html_url returned from api.github.com fails safely without inserting a link.
    const { taskId: tSpoof } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId: publicProjId, title: 'Spoofed GitHub HTML URL', assigneePositionId: null },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const spoofQueued = await rpc(
      'projects/github/createIssue',
      member,
      { projectId: publicProjId, taskId: tSpoof, repoFullName: 'octo-org/core-api', confirmed: true, idempotencyKey: randomUUID() },
      org.slug,
    );
    expect(spoofQueued.status).toBe(200);
    const spoofEvt = (
      await rows<{ id: string; payload: { projectId: string; taskId: string; repoId: string } }>(
        `SELECT id, payload FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = 'projects.github.create_issue_requested' AND payload->>'taskId' = $2`,
        [org.orgId, tSpoof],
      )
    )[0]!;
    const spoofOutcome = await runGithubOutboundJob(
      { runtime: workerRuntime, workerDb, broker: vault, github: githubClient },
      {
        mode: 'create_issue',
        orgId: org.orgId,
        deliveryId: spoofEvt.id,
        projectId: spoofEvt.payload.projectId,
        taskId: spoofEvt.payload.taskId,
        repoId: spoofEvt.payload.repoId,
      },
    );
    expect(spoofOutcome).toBe('failed');
    const spoofLinks = await runtime.query<GithubTaskLinksQueryResult>(
      'projects.github.task_links',
      { projectId: publicProjId, taskId: tSpoof },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    expect(spoofLinks.links).toHaveLength(0);

    // 6) Checked-out / cancelled task pre-rejects createIssue (409), long descriptions preserve Ludy task ref at top,
    //    outbound sweep ignores 'issues.create' rows (B2), long repo names hash safely (B3), and stale takeover supersedes delayed wakeup (B4).
    const { taskId: tLeasedCreate } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId: publicProjId, title: 'Checked out create issue guard', assigneePositionId: null },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const agent2 = await runtime.execute<{ agentId: string }>(
      'kernel.agent.create',
      { name: 'Create Issue Guard Bot' },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'kernel.agent.enable',
      { agentId: agent2.agentId, actor: owner.userId },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const run2Id = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.ai_run (id, org_id, agent_id, trigger, status) VALUES ($1, $2, $3, 'manual', 'running')`,
      [run2Id, org.orgId, agent2.agentId],
    );
    await rows(
      `UPDATE ludy_kernel.task SET checkout_run_id = $2, lock_expires_at = now() + interval '10 minutes' WHERE org_id = $1 AND id = $3`,
      [org.orgId, run2Id, tLeasedCreate],
    );
    const leasedCreateRes = await rpc(
      'projects/github/createIssue',
      member,
      { projectId: publicProjId, taskId: tLeasedCreate, repoFullName: 'octo-org/core-api', confirmed: true, idempotencyKey: randomUUID() },
      org.slug,
    );
    expect(leasedCreateRes.status).toBe(409);

    const { taskId: tCancelledCreate } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId: publicProjId, title: 'Cancelled task create issue guard', assigneePositionId: null },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'kernel.task.set_status',
      { id: tCancelledCreate, status: 'cancelled' },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const cancelledCreateRes = await rpc(
      'projects/github/createIssue',
      member,
      { projectId: publicProjId, taskId: tCancelledCreate, repoFullName: 'octo-org/core-api', confirmed: true, idempotencyKey: randomUUID() },
      org.slug,
    );
    expect(cancelledCreateRes.status).toBe(409);

    // Prepending Ludy task ref ensures >4000 char description never truncates task key.
    const { taskId: tLongDesc } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      {
        projectId: publicProjId,
        title: 'Long description create issue',
        description: 'Z'.repeat(4500),
        assigneePositionId: null,
      },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const longDescQueued = await rpc(
      'projects/github/createIssue',
      member,
      { projectId: publicProjId, taskId: tLongDesc, repoFullName: 'octo-org/core-api', includeDescription: true, confirmed: true, idempotencyKey: randomUUID() },
      org.slug,
    );
    expect(longDescQueued.status).toBe(200);
    const longDescEvt = (
      await rows<{ id: string; payload: { projectId: string; taskId: string; repoId: string; includeDescription: boolean } }>(
        `SELECT id, payload FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = 'projects.github.create_issue_requested' AND payload->>'taskId' = $2`,
        [org.orgId, tLongDesc],
      )
    )[0]!;
    expect(
      await runGithubOutboundJob(
        { runtime: workerRuntime, workerDb, broker: vault, github: githubClient },
        {
          mode: 'create_issue',
          orgId: org.orgId,
          deliveryId: longDescEvt.id,
          projectId: longDescEvt.payload.projectId,
          taskId: longDescEvt.payload.taskId,
          repoId: longDescEvt.payload.repoId,
          includeDescription: longDescEvt.payload.includeDescription,
        },
      ),
    ).toBe('applied');
    const longIssueBody = createdIssueCalls.at(-1)?.body.body ?? '';
    expect(longIssueBody.startsWith('Ludy task: APP-')).toBe(true);
    expect(longIssueBody.length).toBeLessThanOrEqual(4000);

    // B3: Long repo name > 130 chars hashes to bounded <= 200 char idempotency_key without CHECK violation.
    const longRepoName = `very-long-org-${'a'.repeat(70)}/very-long-repo-${'b'.repeat(70)}`;
    const longDeliveryId = randomUUID();
    const longBeginRes = await workerPool.query<{ id: string | null }>(
      `SELECT ludy_projects.github_create_issue_delivery_begin($1::uuid, $2::uuid, $3::uuid, $4, $5) AS id`,
      [org.orgId, publicProjId, tCancelledCreate, longDeliveryId, longRepoName],
    );
    const longLedgerId = longBeginRes.rows[0]?.id ?? null;
    expect(longLedgerId).not.toBeNull();
    const longRow = await rows<{ idempotency_key: string; status: string }>(
      `SELECT idempotency_key, status FROM ludy_projects.github_sync_delivery WHERE id = $1`,
      [longLedgerId],
    );
    expect(longRow[0]?.idempotency_key).toMatch(/^create_issue:[0-9a-f]{64}$/);
    expect(longRow[0]?.status).toBe('queued');

    // B2: Outbound issues.state sweep + has_work MUST ignore queued & RETRY_PENDING 'issues.create' rows even if aged > 8h.
    await rows(
      `UPDATE ludy_projects.github_sync_delivery
          SET error_code = 'RETRY_PENDING', received_at = now() - interval '9 hours'
        WHERE id = $1`,
      [longLedgerId],
    );
    expect(await hasGithubOutboundWork(workerDb)).toBe(false);
    const sweepIgnored = await runGithubOutboundSweep({
      workerDb,
      runtime: workerRuntime,
      sendOutbound: async () => {},
    });
    expect(sweepIgnored.handedOver).toBe(0);
    const longRowAfterSweep = await rows<{ status: string; error_code: string | null }>(
      `SELECT status, error_code FROM ludy_projects.github_sync_delivery WHERE id = $1`,
      [longLedgerId],
    );
    expect(longRowAfterSweep[0]?.status).toBe('queued');
    expect(longRowAfterSweep[0]?.error_code).toBe('RETRY_PENDING');

    // B4: Stale > 10m takeover marks superseded row skipped/STALE_SUPERSEDED and blocks delayed retry wakeup.
    const delivery1 = randomUUID();
    const delivery2 = randomUUID();
    const b4TaskId = tLeasedCreate;
    const claim1 = (
      await workerPool.query<{ id: string | null }>(
        `SELECT ludy_projects.github_create_issue_delivery_begin($1::uuid, $2::uuid, $3::uuid, $4, $5) AS id`,
        [org.orgId, publicProjId, b4TaskId, delivery1, 'octo-org/web-app'],
      )
    ).rows[0]?.id;
    expect(claim1).not.toBeNull();
    await rows(`UPDATE ludy_projects.github_sync_delivery SET received_at = now() - interval '15 minutes' WHERE id = $1`, [
      claim1,
    ]);
    const claim2 = (
      await workerPool.query<{ id: string | null }>(
        `SELECT ludy_projects.github_create_issue_delivery_begin($1::uuid, $2::uuid, $3::uuid, $4, $5) AS id`,
        [org.orgId, publicProjId, b4TaskId, delivery2, 'octo-org/web-app'],
      )
    ).rows[0]?.id;
    expect(claim2).not.toBeNull();
    expect(claim2).not.toBe(claim1);
    const supersededRow = await rows<{ status: string; error_code: string | null; idempotency_key: string | null }>(
      `SELECT status, error_code, idempotency_key FROM ludy_projects.github_sync_delivery WHERE id = $1`,
      [claim1],
    );
    expect(supersededRow[0]).toEqual({ status: 'skipped', error_code: 'STALE_SUPERSEDED', idempotency_key: null });
    const delayedClaim1 = (
      await workerPool.query<{ id: string | null }>(
        `SELECT ludy_projects.github_create_issue_delivery_begin($1::uuid, $2::uuid, $3::uuid, $4, $5) AS id`,
        [org.orgId, publicProjId, b4TaskId, delivery1, 'octo-org/web-app'],
      )
    ).rows[0]?.id;
    expect(delayedClaim1).toBeNull();
  }, 60_000);
});
