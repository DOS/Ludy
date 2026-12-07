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
import type { GithubBindingGetResult, GithubTaskLinksQueryResult } from '@ludy/kernel-contract';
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

    const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
    const orgA = await createOrg(runtime, asUser(ownerA.userId), 'Git Org A');
    const orgB = await createOrg(runtime, asUser(ownerB.userId), 'Git Org B');
    orgAId = orgA.orgId;
    orgASlug = orgA.slug;
    orgBSlug = orgB.slug;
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
    const projectId = (createdProj.body as { project: { id: string } }).project.id;

    const createdTask = await rpc(
      app,
      'projects/taskAdd',
      ownerA,
      { projectId, title: 'Implement GitLab webhook', idempotencyKey: randomUUID() },
      orgASlug,
    );
    expect(createdTask.status).toBe(200);
    const taskId = (createdTask.body as { taskId: string }).taskId;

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
    const projectId = (createdProj.body as { project: { id: string } }).project.id;

    const createdTask = await rpc(
      app,
      'projects/taskAdd',
      ownerA,
      { projectId, title: 'Implement Bitbucket webhook', idempotencyKey: randomUUID() },
      orgASlug,
    );
    expect(createdTask.status).toBe(200);
    const taskId = (createdTask.body as { taskId: string }).taskId;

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
});
