// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15B Slice 1 (#7031, #7026) DB integration tests for GitLab.com and Bitbucket Cloud on real PostgreSQL:
// 1) connectGitlab / connectBitbucket -> sealed credentials -> excluded from kernel.channel.list.
// 2) Webhook intake (/api/projects/gitlab/webhook/:hookKey, /api/projects/bitbucket/webhook/:hookKey):
//    opaque 404 for unknown/mismatched/unentitled/off orgs.
// 3) Worker verification (X-Gitlab-Token constant-time, X-Hub-Signature HMAC-SHA256), 10-refusal auto-stop + rotation.
// 4) Inbound MR/PR link creation with provider, latest_commit_sha, latest_commit_message, subgroup paths, and task auto-transition.
// 5) Cross-org RLS isolation.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createBitbucketClient,
  createGithubClient,
  createGitlabClient,
  type GithubTransport,
} from '@ludy/github';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  isValidGitDetailsUrl,
  isValidGithubDetailsUrl,
  zGithubApplyInboundEventInput,
  type GithubBindingGetResult,
  type GithubBindingSaveResult,
  type GithubOutboundContextResult,
  type GithubTaskLinksQueryResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { processGithubWebhookBatch } from '../src/projects-github-worker.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-projects-git-providers-0123456789';
const ISSUER = 'ludy-auth';
const GITLAB_SECRET = 'gitlab-webhook-secret-987654';
const BITBUCKET_SECRET = 'bitbucket-webhook-secret-987654';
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

function signBitbucket(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

suite('Projects GitLab & Bitbucket integration on PostgreSQL (#7031)', () => {
  const dbName = `ludy_test_projects_git_providers_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let vault: CredentialVault;
  let app: ReturnType<typeof createHttpApp>;
  let appUnentitled: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const ownerA: Person = { subject: 'git-owner-a', email: 'git-owner-a@ludy.test', session: randomUUID(), userId: '' };
  const ownerB: Person = { subject: 'git-owner-b', email: 'git-owner-b@ludy.test', session: randomUUID(), userId: '' };
  const memberA: Person = { subject: 'git-member-a', email: 'git-member-a@example.com', session: randomUUID(), userId: '' };

  async function adminExec(queryText: string, params: unknown[] = []): Promise<pg.QueryResult> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await client.query(queryText, params);
    } finally {
      await client.end();
    }
  }

  const gitlabTransport: GithubTransport = async (req) => {
    const url = new URL(req.url);
    expect(url.hostname).toBe('gitlab.com');
    if (url.pathname === '/api/v4/user') {
      return { status: 200, body: JSON.stringify({ id: 701, username: 'linh.dev' }) };
    }
    if (url.pathname === '/api/v4/projects') {
      return {
        status: 200,
        body: JSON.stringify([
          { id: 9001, path_with_namespace: 'acme/platform/api', default_branch: 'main', visibility: 'private' },
        ]),
      };
    }
    return { status: 404, body: '{}' };
  };

  const bitbucketTransport: GithubTransport = async (req) => {
    const url = new URL(req.url);
    expect(url.hostname).toBe('api.bitbucket.org');
    if (url.pathname === '/2.0/repositories/acme-team') {
      return {
        status: 200,
        body: JSON.stringify({
          values: [
            {
              uuid: '{bb-uuid-1111}',
              full_name: 'acme-team/core-app',
              mainbranch: { name: 'main' },
              is_private: true,
            },
          ],
        }),
      };
    }
    return { status: 404, body: '{}' };
  };

  const githubClient = createGithubClient({
    transport: async () => ({ status: 404, body: '{}' }),
  });
  const gitlabClient = createGitlabClient({ transport: gitlabTransport });
  const bitbucketClient = createBitbucketClient({ transport: bitbucketTransport });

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

  async function rpc(
    targetApp: ReturnType<typeof createHttpApp>,
    path: string,
    who: Person,
    input: unknown,
    orgSlug?: string | null,
  ) {
    const response = await targetApp.request(`/api/rpc/${path}`, {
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

  let orgASlug = '';
  let orgBSlug = '';
  let orgAId = '';

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'git-app-pw', ludy_worker: 'git-worker-pw' });

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };

    const appConn = login('ludy_app', 'git-app-pw');
    const workerConn = login('ludy_worker', 'git-worker-pw');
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

    const commonHttp = {
      config,
      runtime,
      store,
      authenticate: createAuthenticator(config, appDb),
      pool: appPool,
      aiEnabled: false,
      channels: {
        broker: vault,
        sandbox: false,
        github: githubClient,
        gitlab: gitlabClient,
        bitbucket: bitbucketClient,
        publicUrl: 'http://localhost:8080',
      },
      githubWebhookLimits: { address: new RateLimiter({ perMinute: 1000 }), hook: new RateLimiter({ perMinute: 1000 }) },
    };
    app = createHttpApp({ ...commonHttp, billing: { entitlements: async () => ['full'] } });
    appUnentitled = createHttpApp({ ...commonHttp, billing: { entitlements: async () => [] } });

    ownerA.userId = await upsertIdentity(appDb, { issuer: ISSUER, subject: ownerA.subject, email: ownerA.email, name: 'Git Owner A' });
    ownerB.userId = await upsertIdentity(appDb, { issuer: ISSUER, subject: ownerB.subject, email: ownerB.email, name: 'Git Owner B' });
    memberA.userId = await upsertIdentity(appDb, { issuer: ISSUER, subject: memberA.subject, email: memberA.email, name: 'Git Member A' });

    const orgA = await createOrg(runtime, asUser(ownerA.userId), 'Git Org A');
    const orgB = await createOrg(runtime, asUser(ownerB.userId), 'Git Org B');
    orgAId = orgA.orgId;
    orgASlug = orgA.slug;
    orgBSlug = orgB.slug;

    const inv = await runtime.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: memberA.email, role: 'member' },
      { actor: asUser(ownerA.userId), orgId: orgAId, idempotencyKey: randomUUID() },
    );
    await runtime.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] ?? '' },
      { actor: asUser(memberA.userId) },
    );
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('connects GitLab with subgroup repo, hides from channelList, enforces opaque 404, verifies token, syncs MR + commit SHA, and auto-stops on 10 refusals', async () => {
    const createdProj = await rpc(app, 'projects/create', ownerA, { name: 'GitLab Project', idempotencyKey: randomUUID() }, orgASlug);
    expect(createdProj.status).toBe(200);
    const projectId = (createdProj.body as { projectId: string }).projectId;

    const { taskId } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Implement GitLab webhook', assigneePositionId: null },
      { actor: asUser(ownerA.userId), orgId: orgAId, idempotencyKey: randomUUID() },
    );

    const connected = await rpc(
      app,
      'projects/github/connectGitlab',
      ownerA,
      {
        projectId,
        accessToken: 'test-gitlab-token-0123456789',
        webhookSecret: GITLAB_SECRET,
        taskKeyPrefix: 'GLB',
        backfillTaskNumbers: true,
        idempotencyKey: randomUUID(),
      },
      orgASlug,
    );
    expect(connected.status).toBe(200);
    const connBody = connected.body as {
      webhookUrl: string;
      binding: { provider: string; gitProvider: string };
      availableRepos: Array<{ externalRepoId: string; repoFullName: string }>;
    };
    expect(connBody.binding.provider).toBe('gitlab_pat');
    expect(connBody.binding.gitProvider).toBe('gitlab');
    expect(connBody.webhookUrl).toContain('/api/projects/gitlab/webhook/');
    expect(connBody.availableRepos[0]?.repoFullName).toBe('acme/platform/api');

    // Excluded from Social/Inbox channel list
    const channels = await runtime.query<Array<{ provider: string }>>(
      'kernel.channel.list',
      {},
      { actor: { type: 'user', userId: ownerA.userId, aal: 'aal1', sessionId: ownerA.session }, orgId: orgAId },
    );
    expect(channels.some((c) => c.provider.startsWith('gitlab_'))).toBe(false);

    // Bind nested subgroup repo (externalRepoId only, github_repo_id NULL in DB)
    const bound = await rpc(
      app,
      'projects/github/repoBind',
      ownerA,
      {
        projectId,
        externalRepoId: '9001',
        repoFullName: 'acme/platform/api',
        defaultBranch: 'main',
        idempotencyKey: randomUUID(),
      },
      orgASlug,
    );
    expect(bound.status).toBe(200);

    const hookKey = connBody.webhookUrl.split('/').at(-1)!;

    // Opaque 404 on unknown hookKey, unentitled org, and cross-provider endpoint
    const unknownRes = await app.request(`/api/projects/gitlab/webhook/${'a'.repeat(32)}`, {
      method: 'POST',
      headers: { 'x-gitlab-event': 'Merge Request Hook', 'x-gitlab-token': GITLAB_SECRET },
      body: '{}',
    });
    expect(unknownRes.status).toBe(404);

    const unentitledRes = await appUnentitled.request(`/api/projects/gitlab/webhook/${hookKey}`, {
      method: 'POST',
      headers: { 'x-gitlab-event': 'Merge Request Hook', 'x-gitlab-token': GITLAB_SECRET },
      body: '{}',
    });
    expect(unentitledRes.status).toBe(404);

    // Cross-provider endpoint mismatch is accepted at intake (no provider oracle) and refused in worker via event prefix check
    const wrongProviderRes = await app.request(`/api/projects/bitbucket/webhook/${hookKey}`, {
      method: 'POST',
      headers: { 'x-event-key': 'pullrequest:created', 'x-hub-signature': 'sha256=' + '0'.repeat(64) },
      body: '{}',
    });
    expect(wrongProviderRes.status).toBe(202);
    const mismatchBatch = await processGithubWebhookBatch({ workerDb, runtime: workerRuntime, broker: vault });
    expect(mismatchBatch.patRefused).toBe(1);

    // Valid MR merged webhook -> links task + records commit SHA + transitions task to done
    const mrPayload = JSON.stringify({
      project: { id: 9001, path_with_namespace: 'acme/platform/api' },
      user: { username: 'linh.dev' },
      object_attributes: {
        iid: 19,
        title: 'Closes GLB-1 add gitlab sync',
        description: 'Fixes GLB-1',
        state: 'merged',
        action: 'merge',
        draft: false,
        source_branch: 'feat/GLB-1-gitlab',
        url: 'https://gitlab.com/acme/platform/api/-/merge_requests/19',
        updated_at: '2027-05-09T10:00:00Z',
        last_commit: {
          id: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
          message: 'feat: GLB-1 gitlab webhook',
        },
      },
    });
    const intake = await app.request(`/api/projects/gitlab/webhook/${hookKey}`, {
      method: 'POST',
      headers: {
        'x-gitlab-event': 'Merge Request Hook',
        'x-gitlab-token': GITLAB_SECRET,
        'x-gitlab-event-uuid': 'gl-delivery-001',
      },
      body: mrPayload,
    });
    expect(intake.status).toBe(202);

    const batch = await processGithubWebhookBatch({
      workerDb,
      runtime: workerRuntime,
      broker: vault,
    });
    expect(batch.patOk).toBe(1);
    expect(batch.patRefused).toBe(0);

    const linksRes = await rpc(app, 'projects/github/taskLinks', ownerA, { projectId, taskId }, orgASlug);
    expect(linksRes.status).toBe(200);
    const linksBody = linksRes.body as unknown as GithubTaskLinksQueryResult;
    expect(linksBody.links).toHaveLength(1);
    expect(linksBody.links[0]).toMatchObject({
      provider: 'gitlab',
      repoFullName: 'acme/platform/api',
      kind: 'pull_request',
      externalNumber: 19,
      externalState: 'merged',
      latestCommitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      latestCommitMessage: 'feat: GLB-1 gitlab webhook',
    });

    // Cross-org RLS isolation: Org B cannot read Org A's binding or task links
    const crossOrgBinding = await rpc(app, 'projects/github/bindingGet', ownerB, { projectId }, orgBSlug);
    expect(crossOrgBinding.status).toBe(404);

    // 9 more bad tokens (10 total refusals including the cross-provider mismatch) -> auto-stop -> rotatePatHook restores active standing
    for (let i = 0; i < 9; i += 1) {
      const badIntake = await app.request(`/api/projects/gitlab/webhook/${hookKey}`, {
        method: 'POST',
        headers: {
          'x-gitlab-event': 'Issue Hook',
          'x-gitlab-token': 'wrong-token-value',
          'x-gitlab-event-uuid': `gl-bad-${i}`,
        },
        body: '{}',
      });
      expect(badIntake.status).toBe(202);
    }
    const refusedBatch = await processGithubWebhookBatch({ workerDb, runtime: workerRuntime, broker: vault });
    expect(refusedBatch.patRefused).toBe(9);

    const afterStop = await rpc(app, 'projects/github/bindingGet', ownerA, { projectId }, orgASlug);
    expect((afterStop.body as unknown as GithubBindingGetResult).binding?.hookStanding).toBe('stopped');

    const rotated = await rpc(app, 'projects/github/rotatePatHook', ownerA, { projectId }, orgASlug);
    expect(rotated.status).toBe(200);
    expect((rotated.body as { webhookUrl: string; standing: string }).webhookUrl).toContain('/api/projects/gitlab/webhook/');
    expect((rotated.body as { standing: string }).standing).toBe('active');
  });

  it('connects Bitbucket Cloud, hides from channelList, verifies HMAC-SHA256, and links merged PR with commit SHA', async () => {
    const createdProj = await rpc(app, 'projects/create', ownerA, { name: 'Bitbucket Project', idempotencyKey: randomUUID() }, orgASlug);
    expect(createdProj.status).toBe(200);
    const projectId = (createdProj.body as { projectId: string }).projectId;

    const { taskId } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Implement Bitbucket webhook', assigneePositionId: null },
      { actor: asUser(ownerA.userId), orgId: orgAId, idempotencyKey: randomUUID() },
    );

    const connected = await rpc(
      app,
      'projects/github/connectBitbucket',
      ownerA,
      {
        projectId,
        workspace: 'acme-team',
        accessToken: 'bb_token_1234567890abcdef',
        webhookSecret: BITBUCKET_SECRET,
        taskKeyPrefix: 'BBT',
        backfillTaskNumbers: true,
        idempotencyKey: randomUUID(),
      },
      orgASlug,
    );
    expect(connected.status).toBe(200);
    const connBody = connected.body as {
      webhookUrl: string;
      binding: { provider: string; gitProvider: string };
      availableRepos: Array<{ externalRepoId: string; repoFullName: string }>;
    };
    expect(connBody.binding.provider).toBe('bitbucket_token');
    expect(connBody.binding.gitProvider).toBe('bitbucket');
    expect(connBody.webhookUrl).toContain('/api/projects/bitbucket/webhook/');

    // Excluded from Social/Inbox channel list
    const channels = await runtime.query<Array<{ provider: string }>>(
      'kernel.channel.list',
      {},
      { actor: { type: 'user', userId: ownerA.userId, aal: 'aal1', sessionId: ownerA.session }, orgId: orgAId },
    );
    expect(channels.some((c) => c.provider.startsWith('bitbucket_'))).toBe(false);

    const bound = await rpc(
      app,
      'projects/github/repoBind',
      ownerA,
      {
        projectId,
        externalRepoId: 'bb-uuid-1111',
        repoFullName: 'acme-team/core-app',
        defaultBranch: 'main',
        idempotencyKey: randomUUID(),
      },
      orgASlug,
    );
    expect(bound.status).toBe(200);

    const hookKey = connBody.webhookUrl.split('/').at(-1)!;
    const prBody = JSON.stringify({
      repository: { uuid: '{bb-uuid-1111}', full_name: 'acme-team/core-app' },
      actor: { nickname: 'minh_bb' },
      pullrequest: {
        id: 24,
        title: 'Fixes BBT-1 bitbucket sync',
        description: 'Merged cleanly',
        state: 'MERGED',
        updated_on: '2027-05-09T11:30:00Z',
        author: { nickname: 'minh_bb' },
        links: { html: { href: 'https://bitbucket.org/acme-team/core-app/pull-requests/24' } },
        source: {
          branch: { name: 'feat/BBT-1-bb' },
          commit: { hash: '0123456789abcdef0123', message: 'feat: BBT-1 bitbucket webhook' },
        },
      },
    });

    // Bad HMAC is refused in worker
    const badHmac = await app.request(`/api/projects/bitbucket/webhook/${hookKey}`, {
      method: 'POST',
      headers: {
        'x-event-key': 'pullrequest:fulfilled',
        'x-hub-signature': signBitbucket(prBody, 'wrong-secret'),
        'x-request-uuid': 'bb-req-bad',
      },
      body: prBody,
    });
    expect(badHmac.status).toBe(202);
    const badBatch = await processGithubWebhookBatch({ workerDb, runtime: workerRuntime, broker: vault });
    expect(badBatch.patRefused).toBe(1);

    // Valid HMAC succeeds and links PR + commit SHA
    const goodHmac = await app.request(`/api/projects/bitbucket/webhook/${hookKey}`, {
      method: 'POST',
      headers: {
        'x-event-key': 'pullrequest:fulfilled',
        'x-hub-signature': signBitbucket(prBody, BITBUCKET_SECRET),
        'x-request-uuid': 'bb-req-good',
      },
      body: prBody,
    });
    expect(goodHmac.status).toBe(202);
    const okBatch = await processGithubWebhookBatch({ workerDb, runtime: workerRuntime, broker: vault });
    expect(okBatch.patOk).toBe(1);

    const linksRes = await rpc(app, 'projects/github/taskLinks', ownerA, { projectId, taskId }, orgASlug);
    expect(linksRes.status).toBe(200);
    const linksBody = linksRes.body as unknown as GithubTaskLinksQueryResult;
    expect(linksBody.links).toHaveLength(1);
    expect(linksBody.links[0]).toMatchObject({
      provider: 'bitbucket',
      repoFullName: 'acme-team/core-app',
      kind: 'pull_request',
      externalNumber: 24,
      externalState: 'merged',
      latestCommitSha: '0123456789abcdef0123',
      latestCommitMessage: 'feat: BBT-1 bitbucket webhook',
    });
  });

  it('syncs GitLab & Bitbucket review + CI/pipeline webhooks, enforces stale ordering, private-project RLS, and provider-aligned ci_details_url DB checks (#7802)', async () => {
    // Contract validator enforces provider-aligned hosts, no whitespace, and no embedded credentials.
    expect(isValidGitDetailsUrl('https://gitlab.com/acme/platform/api/-/pipelines/501', 'gitlab')).toBe(true);
    expect(isValidGitDetailsUrl('https://github.com/acme/platform/actions/runs/501', 'gitlab')).toBe(false);
    expect(isValidGitDetailsUrl('https://bitbucket.org/acme-team/core-app/pipelines/results/88', 'bitbucket')).toBe(true);
    expect(isValidGitDetailsUrl('https://user:pass@bitbucket.org/acme-team/core-app/pipelines/results/88', 'bitbucket')).toBe(false);
    expect(isValidGithubDetailsUrl('https://github.com/acme/web/actions/runs/1')).toBe(true);

    const badContract = zGithubApplyInboundEventInput.safeParse({
      projectId: randomUUID(),
      provider: 'gitlab',
      repoFullName: 'acme/platform/api',
      eventKind: 'check_suite',
      action: 'completed',
      ciState: 'success',
      ciDetailsUrl: 'https://github.com/acme/platform/actions/runs/501',
      matches: [],
    });
    expect(badContract.success).toBe(false);

    // 1) GitLab private project: MR review actions + Pipeline Hook (by MR iid and by branch/SHA) + RLS + DB CHECK.
    const createdGlProj = await rpc(
      app,
      'projects/create',
      ownerA,
      { name: 'GitLab Private Review CI', visibility: 'private', idempotencyKey: randomUUID() },
      orgASlug,
    );
    expect(createdGlProj.status).toBe(200);
    const glProjectId = (createdGlProj.body as { projectId: string }).projectId;

    const { taskId: glTaskId } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId: glProjectId, title: 'GitLab pipeline and approval parity', assigneePositionId: null },
      { actor: asUser(ownerA.userId), orgId: orgAId, idempotencyKey: randomUUID() },
    );

    const glConnected = await rpc(
      app,
      'projects/github/connectGitlab',
      ownerA,
      {
        projectId: glProjectId,
        accessToken: 'test-gitlab-token-0123456789',
        webhookSecret: GITLAB_SECRET,
        taskKeyPrefix: 'GLR',
        backfillTaskNumbers: true,
        idempotencyKey: randomUUID(),
      },
      orgASlug,
    );
    expect(glConnected.status).toBe(200);
    const glHookKey = (glConnected.body as { webhookUrl: string }).webhookUrl.split('/').at(-1)!;

    expect(
      (
        await rpc(
          app,
          'projects/github/repoBind',
          ownerA,
          {
            projectId: glProjectId,
            externalRepoId: '9001',
            repoFullName: 'acme/platform/api',
            defaultBranch: 'main',
            idempotencyKey: randomUUID(),
          },
          orgASlug,
        )
      ).status,
    ).toBe(200);

    // Same-org non-member cannot read private project binding or links (RESTRICTIVE project_visibility RLS).
    expect((await rpc(app, 'projects/github/bindingGet', memberA, { projectId: glProjectId }, orgASlug)).status).toBe(404);
    expect(
      (await rpc(app, 'projects/github/taskLinks', memberA, { projectId: glProjectId, taskId: glTaskId }, orgASlug)).status,
    ).toBe(404);

    // Open MR !42 to link task with branch and commit SHA.
    const sendGl = async (event: string, payload: unknown, token = GITLAB_SECRET) => {
      const res = await app.request(`/api/projects/gitlab/webhook/${glHookKey}`, {
        method: 'POST',
        headers: {
          'x-gitlab-event': event,
          'x-gitlab-token': token,
          'x-gitlab-event-uuid': randomUUID(),
        },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(202);
      return processGithubWebhookBatch({ workerDb, runtime: workerRuntime, broker: vault });
    };

    const glOpenBatch = await sendGl('Merge Request Hook', {
      project: { id: 9001, path_with_namespace: 'acme/platform/api' },
      user: { username: 'linh.dev' },
      object_attributes: {
        iid: 42,
        title: 'Closes GLR-1 review and pipeline sync',
        description: 'Ready for review',
        state: 'opened',
        action: 'open',
        draft: false,
        source_branch: 'feat/GLR-1-review',
        url: 'https://gitlab.com/acme/platform/api/-/merge_requests/42',
        updated_at: '2027-05-14T09:30:00Z',
        last_commit: {
          id: '11223344556677889900aabbccddeeff00112233',
          message: 'feat: GLR-1 initial commit',
        },
      },
    });
    expect(glOpenBatch.patOk).toBe(1);

    // Constant-time token refusal on Pipeline Hook.
    const glBadToken = await sendGl(
      'Pipeline Hook',
      {
        project: { id: 9001, path_with_namespace: 'acme/platform/api' },
        object_attributes: { id: 500, ref: 'feat/GLR-1-review', status: 'success' },
      },
      'wrong-gitlab-token',
    );
    expect(glBadToken.patRefused).toBe(1);

    // MR approved -> stale unapproved ignored -> newer unapproved resets to pending.
    expect(
      (
        await sendGl('Merge Request Hook', {
          project: { id: 9001, path_with_namespace: 'acme/platform/api' },
          user: { username: 'lead.gl' },
          object_attributes: {
            iid: 42,
            action: 'approved',
            source_branch: 'feat/GLR-1-review',
            url: 'https://gitlab.com/acme/platform/api/-/merge_requests/42',
            updated_at: '2027-05-14T10:00:00Z',
          },
        })
      ).patOk,
    ).toBe(1);
    expect(
      (
        await sendGl('Merge Request Hook', {
          project: { id: 9001, path_with_namespace: 'acme/platform/api' },
          user: { username: 'lead.gl' },
          object_attributes: {
            iid: 42,
            action: 'unapproved',
            source_branch: 'feat/GLR-1-review',
            url: 'https://gitlab.com/acme/platform/api/-/merge_requests/42',
            updated_at: '2027-05-14T09:50:00Z',
          },
        })
      ).patOk,
    ).toBe(1);
    let glLinks = (
      await rpc(app, 'projects/github/taskLinks', ownerA, { projectId: glProjectId, taskId: glTaskId }, orgASlug)
    ).body as unknown as GithubTaskLinksQueryResult;
    expect(glLinks.links[0]?.reviewState).toBe('approved');
    const glLinkId = glLinks.links[0]?.id ?? '';

    expect(
      (
        await sendGl('Merge Request Hook', {
          project: { id: 9001, path_with_namespace: 'acme/platform/api' },
          user: { username: 'lead.gl' },
          object_attributes: {
            iid: 42,
            action: 'unapproved',
            source_branch: 'feat/GLR-1-review',
            url: 'https://gitlab.com/acme/platform/api/-/merge_requests/42',
            updated_at: '2027-05-14T10:10:00Z',
          },
        })
      ).patOk,
    ).toBe(1);

    // Pipeline Hook matched via merge_request.iid -> sets ciState + canonical gitlab.com URL; stale older pipeline ignored.
    expect(
      (
        await sendGl('Pipeline Hook', {
          project: { id: 9001, path_with_namespace: 'acme/platform/api' },
          object_attributes: {
            id: 501,
            ref: 'feat/GLR-1-review',
            sha: '11223344556677889900aabbccddeeff00112233',
            status: 'success',
            finished_at: '2027-05-14T10:20:00Z',
          },
          merge_request: { iid: 42, source_branch: 'feat/GLR-1-review' },
        })
      ).patOk,
    ).toBe(1);
    expect(
      (
        await sendGl('Pipeline Hook', {
          project: { id: 9001, path_with_namespace: 'acme/platform/api' },
          object_attributes: {
            id: 500,
            ref: 'feat/GLR-1-review',
            sha: '11223344556677889900aabbccddeeff00112233',
            status: 'failed',
            finished_at: '2027-05-14T10:05:00Z',
          },
          merge_request: { iid: 42, source_branch: 'feat/GLR-1-review' },
        })
      ).patOk,
    ).toBe(1);

    glLinks = (
      await rpc(app, 'projects/github/taskLinks', ownerA, { projectId: glProjectId, taskId: glTaskId }, orgASlug)
    ).body as unknown as GithubTaskLinksQueryResult;
    expect(glLinks.links[0]).toMatchObject({
      reviewState: 'pending',
      ciState: 'success',
      ciDetailsUrl: 'https://gitlab.com/acme/platform/api/-/pipelines/501',
    });

    // Newer Pipeline Hook without merge_request (matched via branch/SHA) + spoofed URL -> updates ciState, nulls ciDetailsUrl.
    expect(
      (
        await sendGl('Pipeline Hook', {
          project: { id: 9001, path_with_namespace: 'acme/platform/api' },
          object_attributes: {
            id: 502,
            ref: 'feat/GLR-1-review',
            sha: '11223344556677889900aabbccddeeff00112233',
            status: 'failed',
            url: 'https://evil.example/steal',
            finished_at: '2027-05-14T10:30:00Z',
          },
        })
      ).patOk,
    ).toBe(1);
    glLinks = (
      await rpc(app, 'projects/github/taskLinks', ownerA, { projectId: glProjectId, taskId: glTaskId }, orgASlug)
    ).body as unknown as GithubTaskLinksQueryResult;
    expect(glLinks.links[0]).toMatchObject({
      ciState: 'failure',
      ciDetailsUrl: null,
    });

    // DB CHECK constraint directly refuses cross-provider, credential-bearing, whitespace, and off-host ci_details_url.
    for (const badUrl of [
      'https://github.com/acme/platform/actions/runs/501',
      'https://bitbucket.org/acme/platform/pipelines/results/501',
      'https://user:pass@gitlab.com/acme/platform/api/-/pipelines/501',
      'https://gitlab.com/acme/platform/api/-/pipelines/501 extra',
      'javascript:alert(1)',
    ]) {
      await expect(
        adminExec(`UPDATE ludy_projects.github_task_link SET ci_details_url = $1 WHERE id = $2`, [badUrl, glLinkId]),
      ).rejects.toThrow(/github_task_link_ci_details_url_check/);
    }
    await expect(
      adminExec(`UPDATE ludy_projects.github_task_link SET ci_details_url = $1 WHERE id = $2`, [
        'https://gitlab.com/acme/platform/api/-/pipelines/501',
        glLinkId,
      ]),
    ).resolves.toBeDefined();

    // 2) Bitbucket project: PR review actions + commit-status (short SHA match + third-party CI URL stripped to null) + DB CHECK.
    const createdBbProj = await rpc(
      app,
      'projects/create',
      ownerA,
      { name: 'Bitbucket Review CI', idempotencyKey: randomUUID() },
      orgASlug,
    );
    expect(createdBbProj.status).toBe(200);
    const bbProjectId = (createdBbProj.body as { projectId: string }).projectId;

    const { taskId: bbTaskId } = await runtime.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId: bbProjectId, title: 'Bitbucket review and build status parity', assigneePositionId: null },
      { actor: asUser(ownerA.userId), orgId: orgAId, idempotencyKey: randomUUID() },
    );

    const bbConnected = await rpc(
      app,
      'projects/github/connectBitbucket',
      ownerA,
      {
        projectId: bbProjectId,
        workspace: 'acme-team',
        accessToken: 'bb_token_1234567890abcdef',
        webhookSecret: BITBUCKET_SECRET,
        taskKeyPrefix: 'BBR',
        backfillTaskNumbers: true,
        idempotencyKey: randomUUID(),
      },
      orgASlug,
    );
    expect(bbConnected.status).toBe(200);
    const bbHookKey = (bbConnected.body as { webhookUrl: string }).webhookUrl.split('/').at(-1)!;

    expect(
      (
        await rpc(
          app,
          'projects/github/repoBind',
          ownerA,
          {
            projectId: bbProjectId,
            externalRepoId: 'bb-uuid-1111',
            repoFullName: 'acme-team/core-app',
            defaultBranch: 'main',
            idempotencyKey: randomUUID(),
          },
          orgASlug,
        )
      ).status,
    ).toBe(200);

    const sendBb = async (event: string, payload: unknown, secret = BITBUCKET_SECRET) => {
      const body = JSON.stringify(payload);
      const res = await app.request(`/api/projects/bitbucket/webhook/${bbHookKey}`, {
        method: 'POST',
        headers: {
          'x-event-key': event,
          'x-hub-signature': signBitbucket(body, secret),
          'x-request-uuid': randomUUID(),
        },
        body,
      });
      expect(res.status).toBe(202);
      return processGithubWebhookBatch({ workerDb, runtime: workerRuntime, broker: vault });
    };

    expect(
      (
        await sendBb('pullrequest:created', {
          repository: { uuid: '{bb-uuid-1111}', full_name: 'acme-team/core-app' },
          actor: { nickname: 'minh_bb' },
          pullrequest: {
            id: 77,
            title: 'Closes BBR-1 bitbucket review and CI',
            description: 'Initial PR',
            state: 'OPEN',
            updated_on: '2027-05-14T10:45:00Z',
            author: { nickname: 'minh_bb' },
            links: { html: { href: 'https://bitbucket.org/acme-team/core-app/pull-requests/77' } },
            source: {
              branch: { name: 'feat/BBR-1-ci' },
              commit: { hash: 'abcdef0123456789abcdef0123456789abcdef01', message: 'feat: BBR-1 initial' },
            },
          },
        })
      ).patOk,
    ).toBe(1);

    // Bad HMAC on commit_status is refused.
    const bbBadSig = await sendBb(
      'repo:commit_status_created',
      {
        repository: { uuid: '{bb-uuid-1111}', full_name: 'acme-team/core-app' },
        commit_status: { state: 'SUCCESSFUL', refname: 'feat/BBR-1-ci' },
      },
      'wrong-bb-secret',
    );
    expect(bbBadSig.patRefused).toBe(1);

    // pullrequest:approved -> stale changes_request ignored -> newer changes_request_created applied -> changes_request_removed resets to pending.
    expect(
      (
        await sendBb('pullrequest:approved', {
          repository: { uuid: '{bb-uuid-1111}', full_name: 'acme-team/core-app' },
          approval: { date: '2027-05-14T11:00:00Z', user: { nickname: 'rev_bb' } },
          pullrequest: {
            id: 77,
            links: { html: { href: 'https://bitbucket.org/acme-team/core-app/pull-requests/77' } },
            source: { branch: { name: 'feat/BBR-1-ci' } },
          },
        })
      ).patOk,
    ).toBe(1);
    expect(
      (
        await sendBb('pullrequest:changes_request_created', {
          repository: { uuid: '{bb-uuid-1111}', full_name: 'acme-team/core-app' },
          changes_request: { date: '2027-05-14T10:50:00Z', user: { nickname: 'rev_bb' } },
          pullrequest: {
            id: 77,
            links: { html: { href: 'https://bitbucket.org/acme-team/core-app/pull-requests/77' } },
            source: { branch: { name: 'feat/BBR-1-ci' } },
          },
        })
      ).patOk,
    ).toBe(1);

    let bbLinks = (
      await rpc(app, 'projects/github/taskLinks', ownerA, { projectId: bbProjectId, taskId: bbTaskId }, orgASlug)
    ).body as unknown as GithubTaskLinksQueryResult;
    expect(bbLinks.links[0]?.reviewState).toBe('approved');
    const bbLinkId = bbLinks.links[0]?.id ?? '';

    expect(
      (
        await sendBb('pullrequest:changes_request_created', {
          repository: { uuid: '{bb-uuid-1111}', full_name: 'acme-team/core-app' },
          changes_request: { date: '2027-05-14T11:10:00Z', user: { nickname: 'lead_bb' } },
          pullrequest: {
            id: 77,
            links: { html: { href: 'https://bitbucket.org/acme-team/core-app/pull-requests/77' } },
            source: { branch: { name: 'feat/BBR-1-ci' } },
          },
        })
      ).patOk,
    ).toBe(1);

    // repo:commit_status_created matched by short commit SHA without refname + valid bitbucket.org URL.
    expect(
      (
        await sendBb('repo:commit_status_created', {
          repository: { uuid: '{bb-uuid-1111}', full_name: 'acme-team/core-app' },
          commit_status: {
            state: 'INPROGRESS',
            refname: null,
            url: 'https://bitbucket.org/acme-team/core-app/pipelines/results/88',
            updated_on: '2027-05-14T11:20:00Z',
            commit: { hash: 'abcdef012345' },
          },
        })
      ).patOk,
    ).toBe(1);
    // Stale commit_status_updated ignored.
    expect(
      (
        await sendBb('repo:commit_status_updated', {
          repository: { uuid: '{bb-uuid-1111}', full_name: 'acme-team/core-app' },
          commit_status: {
            state: 'FAILED',
            refname: 'feat/BBR-1-ci',
            url: 'https://bitbucket.org/acme-team/core-app/pipelines/results/87',
            updated_on: '2027-05-14T11:05:00Z',
            commit: { hash: 'abcdef012345' },
          },
        })
      ).patOk,
    ).toBe(1);

    bbLinks = (
      await rpc(app, 'projects/github/taskLinks', ownerA, { projectId: bbProjectId, taskId: bbTaskId }, orgASlug)
    ).body as unknown as GithubTaskLinksQueryResult;
    expect(bbLinks.links[0]).toMatchObject({
      reviewState: 'changes_requested',
      ciState: 'pending',
      ciDetailsUrl: 'https://bitbucket.org/acme-team/core-app/pipelines/results/88',
    });

    // External third-party CI URL (Jenkins) succeeds with ciState='success' and ciDetailsUrl=null.
    expect(
      (
        await sendBb('repo:commit_status_updated', {
          repository: { uuid: '{bb-uuid-1111}', full_name: 'acme-team/core-app' },
          commit_status: {
            state: 'SUCCESSFUL',
            refname: 'feat/BBR-1-ci',
            url: 'https://ci.jenkins.example/job/core-app/88',
            updated_on: '2027-05-14T11:30:00Z',
            commit: { hash: 'abcdef0123456789abcdef0123456789abcdef01' },
          },
        })
      ).patOk,
    ).toBe(1);
    bbLinks = (
      await rpc(app, 'projects/github/taskLinks', ownerA, { projectId: bbProjectId, taskId: bbTaskId }, orgASlug)
    ).body as unknown as GithubTaskLinksQueryResult;
    expect(bbLinks.links[0]).toMatchObject({
      ciState: 'success',
      ciDetailsUrl: null,
    });

    // pullrequest:changes_request_removed resets reviewState back to pending.
    expect(
      (
        await sendBb('pullrequest:changes_request_removed', {
          repository: { uuid: '{bb-uuid-1111}', full_name: 'acme-team/core-app' },
          changes_request: { date: '2027-05-14T11:35:00Z', user: { nickname: 'lead_bb' } },
          pullrequest: {
            id: 77,
            links: { html: { href: 'https://bitbucket.org/acme-team/core-app/pull-requests/77' } },
            source: { branch: { name: 'feat/BBR-1-ci' } },
          },
        })
      ).patOk,
    ).toBe(1);
    bbLinks = (
      await rpc(app, 'projects/github/taskLinks', ownerA, { projectId: bbProjectId, taskId: bbTaskId }, orgASlug)
    ).body as unknown as GithubTaskLinksQueryResult;
    expect(bbLinks.links[0]?.reviewState).toBe('pending');

    // DB CHECK constraint directly refuses cross-provider and credential-bearing URLs on Bitbucket link.
    for (const badUrl of [
      'https://gitlab.com/acme-team/core-app/-/pipelines/88',
      'https://github.com/acme-team/core-app/actions/runs/88',
      'https://user:pass@bitbucket.org/acme-team/core-app/pipelines/results/88',
    ]) {
      await expect(
        adminExec(`UPDATE ludy_projects.github_task_link SET ci_details_url = $1 WHERE id = $2`, [badUrl, bbLinkId]),
      ).rejects.toThrow(/github_task_link_ci_details_url_check/);
    }
    await expect(
      adminExec(`UPDATE ludy_projects.github_task_link SET ci_details_url = $1 WHERE id = $2`, [
        'https://bitbucket.org/acme-team/core-app/pipelines/results/88',
        bbLinkId,
      ]),
    ).resolves.toBeDefined();
  });

  it('shares one org GitLab account across projects without pasting its token again, for admins of that org only (#14106)', async () => {
    const newProject = async (name: string): Promise<string> => {
      const res = await rpc(app, 'projects/create', ownerA, { name, idempotencyKey: randomUUID() }, orgASlug);
      expect(res.status).toBe(200);
      return (res.body as { projectId: string }).projectId;
    };
    const connect = {
      provider: 'gitlab',
      accessToken: 'test-gitlab-token-0123456789',
      webhookSecret: GITLAB_SECRET,
    };
    const denied = await rpc(app, 'projects/github/accountConnect', memberA, connect, orgASlug);
    expect(denied.status).toBe(403);
    expect((await rpc(app, 'projects/github/accounts', memberA, {}, orgASlug)).status).toBe(403);

    const connected = await rpc(app, 'projects/github/accountConnect', ownerA, connect, orgASlug);
    expect(connected.status).toBe(200);
    const { connectionId, webhookUrl, repoCount } = connected.body as { connectionId: string; webhookUrl: string | null; repoCount: number };
    expect(webhookUrl).toContain('/api/projects/gitlab/webhook/');
    expect(repoCount).toBe(1);

    // Connecting again keeps the same account and its working webhook address.
    const again = await rpc(app, 'projects/github/accountConnect', ownerA, connect, orgASlug);
    expect(again.body).toMatchObject({ connectionId, webhookUrl: null, reconnected: true });

    const repos = await rpc(app, 'projects/github/accountRepos', ownerA, { connectionId }, orgASlug);
    expect(repos.status).toBe(200);
    expect(repos.body).toEqual({
      repos: [
        { provider: 'gitlab', githubRepoId: '9001', externalRepoId: '9001', repoFullName: 'acme/platform/api', defaultBranch: 'main', privateRepo: true },
      ],
    });
    expect((await rpc(app, 'projects/github/accountRepos', memberA, { connectionId }, orgASlug)).status).toBe(403);
    expect((await rpc(app, 'projects/github/accountRepos', ownerB, { connectionId }, orgBSlug)).status).toBe(404);
    expect((await rpc(app, 'projects/github/accountRotateHook', ownerB, { connectionId }, orgBSlug)).status).toBe(404);
    expect((await rpc(app, 'projects/github/accounts', ownerB, {}, orgBSlug)).body).toMatchObject({ accounts: [] });

    const first = await newProject('Shared Git One');
    const second = await newProject('Shared Git Two');
    const useShared = (projectId: string, taskKeyPrefix: string, externalRepoId = '9001') => ({
      projectId,
      channelConnectionId: connectionId,
      githubEnabled: true,
      taskKeyPrefix,
      // The name and branch come from the account, never from the browser.
      repo: { externalRepoId, repoFullName: 'acme/renamed-in-the-browser', defaultBranch: 'main' },
      idempotencyKey: randomUUID(),
    });
    const unreachable = await rpc(app, 'projects/github/bindingSave', ownerA, useShared(first, 'SGA', '9999'), orgASlug);
    expect(unreachable.status).toBe(404);
    const taskIn = async (projectId: string): Promise<string> => {
      const created = await runtime.execute<{ taskId: string }>(
        'projects.task.create',
        { projectId, title: 'Shared account task', assigneePositionId: null },
        { actor: asUser(ownerA.userId), orgId: orgAId, idempotencyKey: randomUUID() },
      );
      return created.taskId;
    };
    const firstSave = useShared(first, 'SGA');
    for (const input of [firstSave, useShared(second, 'SGB')]) {
      const saved = await rpc(app, 'projects/github/bindingSave', ownerA, input, orgASlug);
      expect(saved.status).toBe(200);
      expect((saved.body as unknown as GithubBindingSaveResult).binding.repos).toMatchObject([
        { provider: 'gitlab', externalRepoId: '9001', repoFullName: 'acme/platform/api' },
      ]);
    }

    // One delivery to the shared address reaches every project that bound the repository, even when one of them fails.
    const tasks = { [first]: await taskIn(first), [second]: await taskIn(second) };
    const linksOf = async (projectId: string) => {
      const res = await rpc(app, 'projects/github/taskLinks', ownerA, { projectId, taskId: tasks[projectId] }, orgASlug);
      expect(res.status).toBe(200);
      return (res.body as unknown as GithubTaskLinksQueryResult).links;
    };
    const deliver = async (iid: number) => {
      const intake = await app.request(new URL(webhookUrl ?? '').pathname, {
        method: 'POST',
        headers: {
          'x-gitlab-event': 'Merge Request Hook',
          'x-gitlab-token': GITLAB_SECRET,
          'x-gitlab-event-uuid': `gl-shared-${iid}`,
        },
        body: JSON.stringify({
          project: { id: 9001, path_with_namespace: 'acme/platform/api' },
          user: { username: 'linh.dev' },
          object_attributes: {
            iid,
            title: 'SGA-1 SGB-1 shared change',
            description: '',
            state: 'opened',
            action: 'open',
            draft: false,
            source_branch: `feat/shared-${iid}`,
            url: `https://gitlab.com/acme/platform/api/-/merge_requests/${iid}`,
            updated_at: '2027-05-09T10:00:00Z',
            last_commit: { id: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', message: 'feat: shared' },
          },
        }),
      });
      expect(intake.status).toBe(202);
    };
    await deliver(31);
    await processGithubWebhookBatch({ workerDb, runtime: workerRuntime, broker: vault });
    expect((await linksOf(first)).map((l) => l.externalNumber)).toEqual([31]);
    expect((await linksOf(second)).map((l) => l.externalNumber)).toEqual([31]);
    for (const failing of [first, second]) {
      const other = failing === first ? second : first;
      const iid = failing === first ? 32 : 33;
      const failingRuntime = {
        appOn: workerRuntime.appOn.bind(workerRuntime),
        query: workerRuntime.query.bind(workerRuntime),
        execute: (...args: Parameters<Runtime['execute']>) =>
          (args[1] as { projectId?: string }).projectId === failing
            ? Promise.reject(new Error('project failed'))
            : workerRuntime.execute(...args),
      } as unknown as Runtime;
      await deliver(iid);
      await expect(processGithubWebhookBatch({ workerDb, runtime: failingRuntime, broker: vault })).rejects.toThrow('project failed');
      expect((await linksOf(other)).map((l) => l.externalNumber)).toContain(iid);
      expect((await linksOf(failing)).map((l) => l.externalNumber)).not.toContain(iid);
    }

    const sharedAccount = async () => {
      const res = await rpc(app, 'projects/github/accounts', ownerA, {}, orgASlug);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain(connect.accessToken);
      return (res.body as { accounts: Array<{ id: string }> }).accounts.find((a) => a.id === connectionId);
    };
    expect(await sharedAccount()).toMatchObject({ orgWide: true, status: 'active', projectCount: 2, gitProvider: 'gitlab', hookStanding: 'active' });
    // A project cannot rotate the webhook address the other one depends on.
    const projectRotate = await rpc(app, 'projects/github/rotatePatHook', ownerA, { projectId: first }, orgASlug);
    expect(projectRotate.status).toBe(409);
    expect(projectRotate.body?.code).toBe('GITHUB_ACCOUNT_SHARED');

    // One project moving to its own token never closes the account the other project still uses.
    const own = await rpc(app, 'projects/github/connectGitlab', ownerA, { ...connect, provider: undefined, projectId: first, idempotencyKey: randomUUID() }, orgASlug);
    expect(own.status).toBe(200);
    expect(await sharedAccount()).toMatchObject({ status: 'active', projectCount: 1 });

    // A late retry of the earlier save answers as it did then and leaves the connection in use alone.
    expect((await rpc(app, 'projects/github/bindingSave', ownerA, firstSave, orgASlug)).status).toBe(200);
    const stillOwn = await rpc(app, 'projects/github/bindingGet', ownerA, { projectId: first }, orgASlug);
    expect((stillOwn.body as unknown as GithubBindingGetResult).binding).toMatchObject({
      connectionStatus: 'active',
      externalAccountId: `701:${first}`,
    });

    // The first project's own connection cannot be used by the second one, and the refusal changes nothing.
    const ownId = (own.body as { binding: { channelConnectionId: string } }).binding.channelConnectionId;
    const borrowed = await rpc(
      app,
      'projects/github/bindingSave',
      ownerA,
      { projectId: second, channelConnectionId: ownId, githubEnabled: true, idempotencyKey: randomUUID() },
      orgASlug,
    );
    expect(borrowed.status).toBe(404);
    expect(await sharedAccount()).toMatchObject({ projectCount: 1 });

    const rotated = await rpc(app, 'projects/github/accountRotateHook', ownerA, { connectionId }, orgASlug);
    expect(rotated.status).toBe(200);
    expect((rotated.body as { webhookUrl: string }).webhookUrl).toContain('/api/projects/gitlab/webhook/');

    const closed = await rpc(app, 'channels/disconnect', ownerA, { connectionId, idempotencyKey: randomUUID() }, orgASlug);
    expect(closed.status).toBe(200);
    expect(await sharedAccount()).toBeUndefined();
    expect((await rpc(app, 'projects/github/accountRepos', ownerA, { connectionId }, orgASlug)).status).toBe(404);

    // The project left without an account picks one of another provider: the old provider's repository goes in the same save.
    const bitbucket = await rpc(
      app,
      'projects/github/accountConnect',
      ownerA,
      { ...connect, provider: 'bitbucket', workspace: 'acme-team' },
      orgASlug,
    );
    expect(bitbucket.status).toBe(200);
    const moved = await rpc(
      app,
      'projects/github/bindingSave',
      ownerA,
      {
        projectId: second,
        channelConnectionId: (bitbucket.body as { connectionId: string }).connectionId,
        githubEnabled: true,
        repo: { externalRepoId: '{bb-uuid-1111}', repoFullName: 'acme-team/core-app', defaultBranch: 'main' },
        idempotencyKey: randomUUID(),
      },
      orgASlug,
    );
    expect(moved.status).toBe(200);
    const movedRepos = (moved.body as unknown as GithubBindingSaveResult).binding.repos;
    expect(movedRepos.map((r) => [r.provider, r.externalRepoId])).toEqual([['bitbucket', '{bb-uuid-1111}']]);

    // A link kept from GitLab never counts as bound through a Bitbucket repository of the same name.
    await adminExec(`UPDATE ludy_projects.github_project_repo SET repo_full_name = 'acme/platform/api' WHERE project_id = $1`, [second]);
    const kept = (await linksOf(second))[0];
    if (!kept) throw new Error('Expected the GitLab link to be kept');
    const outbound = await workerRuntime.query<GithubOutboundContextResult>(
      'projects.github.outbound_context',
      { projectId: second, taskId: tasks[second], linkId: kept.id },
      { actor: { type: 'system', component: 'projects.github' }, orgId: orgAId },
    );
    expect(outbound).toMatchObject({ repoBound: false, link: { provider: 'gitlab' } });
  });
});
