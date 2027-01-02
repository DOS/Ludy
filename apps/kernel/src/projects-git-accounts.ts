// SPDX-License-Identifier: AGPL-3.0-only
// Organization-level Git accounts (#14106, ADR-0060): connect one GitHub, GitLab or Bitbucket token for the whole org, list the
// repositories of a connected account, and rotate its webhook address. The API seals a token and never opens one (ADR-0025): the
// repository names a token reaches are kept as the connection's scopes, and only a GitHub App installation is listed live.
import { randomBytes } from 'node:crypto';
import type { BitbucketClient, GithubClient, GithubUserInstallation, GitlabClient } from '@ludy/github';
import type { ChannelConnectInput } from '@ludy/kernel';
import {
  encodeGitRepoScopes,
  type GitAccountConnectRpcInput,
  type GitAccountConnectRpcResult,
  type GitAccountSource,
  type GithubAvailableRepo,
  type GithubHookSetResult,
  type GithubHookStatusResult,
  type GithubProviderId,
} from '@ludy/kernel-contract';
import { DomainError, type CredentialBroker, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { githubHookKeyHash } from './projects-github-webhook.ts';

type TokenProviderId = Exclude<GithubProviderId, 'github_app'>;

const WEBHOOK_SEGMENT: Record<TokenProviderId, 'github' | 'gitlab' | 'bitbucket'> = {
  github_pat: 'github',
  gitlab_pat: 'gitlab',
  bitbucket_token: 'bitbucket',
};

export interface GitAccountDeps {
  readonly runtime: Runtime;
  readonly broker: CredentialBroker;
  readonly github?: GithubClient | undefined;
  readonly gitlab?: GitlabClient | undefined;
  readonly bitbucket?: BitbucketClient | undefined;
  // The address webhooks reach the API at.
  readonly webhookBase: string;
  // Turns a provider client's error into the answer the user sees.
  readonly failure: (error: unknown) => DomainError;
}

interface Scope {
  readonly orgId: string;
  readonly actor: UserActor;
}

interface InspectedAccount {
  readonly provider: TokenProviderId;
  readonly externalAccountId: string;
  readonly displayName: string;
  readonly secret: Record<string, string>;
  readonly scopes: string[];
}

async function inspectAccount(deps: GitAccountDeps, input: GitAccountConnectRpcInput): Promise<InspectedAccount> {
  const refused = (error: unknown): never => {
    throw deps.failure(error);
  };
  const secret = { accessToken: input.accessToken, webhookSecret: input.webhookSecret };
  if (input.provider === 'github') {
    if (!deps.github) throw new DomainError('GITHUB_UNAVAILABLE', 503, 'Kết nối GitHub chưa sẵn sàng trên máy chủ');
    const summary = await deps.github.inspectPatAndListRepos(input.accessToken).catch(refused);
    return {
      provider: 'github_pat',
      externalAccountId: summary.accountId,
      displayName: `@${summary.accountLogin}`,
      secret,
      scopes: encodeGitRepoScopes(summary.repos.map((r) => ({ ...r, id: r.githubRepoId }))),
    };
  }
  if (input.provider === 'gitlab') {
    if (!deps.gitlab) throw new DomainError('GITLAB_UNAVAILABLE', 503, 'Kết nối GitLab chưa sẵn sàng trên máy chủ');
    const summary = await deps.gitlab.inspectPatAndListProjects(input.accessToken).catch(refused);
    return {
      provider: 'gitlab_pat',
      externalAccountId: summary.accountId,
      displayName: `@${summary.accountLogin}`,
      secret,
      scopes: encodeGitRepoScopes(summary.repos.map((r) => ({ ...r, id: r.externalRepoId }))),
    };
  }
  if (!deps.bitbucket) throw new DomainError('BITBUCKET_UNAVAILABLE', 503, 'Kết nối Bitbucket chưa sẵn sàng trên máy chủ');
  const summary = await deps.bitbucket.inspectTokenAndListRepos(input.accessToken, input.workspace ?? '').catch(refused);
  return {
    provider: 'bitbucket_token',
    externalAccountId: summary.workspace,
    displayName: summary.workspace,
    secret: { ...secret, workspace: summary.workspace },
    scopes: encodeGitRepoScopes(summary.repos.map((r) => ({ ...r, id: r.externalRepoId }))),
  };
}

async function setHook(deps: GitAccountDeps, scope: Scope, connectionId: string, provider: TokenProviderId): Promise<string> {
  const hookKey = randomBytes(24).toString('base64url');
  await deps.runtime.execute<GithubHookSetResult>(
    'projects.github.hook_set',
    { connectionId, hookKeySha256: githubHookKeyHash(hookKey) },
    scope,
  );
  return `${deps.webhookBase.replace(/\/+$/, '')}/api/projects/${WEBHOOK_SEGMENT[provider]}/webhook/${hookKey}`;
}

export async function connectGitAccount(
  deps: GitAccountDeps,
  scope: Scope,
  input: GitAccountConnectRpcInput,
): Promise<GitAccountConnectRpcResult> {
  const account = await inspectAccount(deps, input);
  const sealed = deps.broker.seal(JSON.stringify(account.secret), {
    orgId: scope.orgId,
    provider: account.provider,
    externalAccountId: account.externalAccountId,
  });
  const conn = await deps.runtime.execute<{ connectionId: string; reconnected: boolean }>(
    'kernel.channel.connect',
    {
      provider: account.provider,
      externalAccountId: account.externalAccountId,
      displayName: input.displayName ?? account.displayName,
      scopes: account.scopes,
      expiresAt: null,
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    } satisfies ChannelConnectInput,
    scope,
  );
  try {
    // Reconnecting (a new token, or a fresh repository list) keeps a working webhook address: every repository already points at it.
    const hook = await deps.runtime.query<GithubHookStatusResult>('projects.github.hook_status', { connectionId: conn.connectionId }, scope);
    const webhookUrl = hook.standing === 'active' ? null : await setHook(deps, scope, conn.connectionId, account.provider);
    return { connectionId: conn.connectionId, webhookUrl, repoCount: account.scopes.length, reconnected: conn.reconnected };
  } catch (error) {
    if (!conn.reconnected) {
      await deps.runtime.execute('kernel.channel.disconnect', { connectionId: conn.connectionId }, scope).catch(() => {});
    }
    throw error;
  }
}

const accountSource = (deps: Pick<GitAccountDeps, 'runtime'>, scope: Scope, connectionId: string): Promise<GitAccountSource> =>
  deps.runtime.query<GitAccountSource>('projects.github.account_source', { connectionId }, scope);

export async function rotateGitAccountHook(deps: GitAccountDeps, scope: Scope, connectionId: string): Promise<{ webhookUrl: string }> {
  const source = await accountSource(deps, scope, connectionId);
  if (source.provider === 'github_app') {
    throw new DomainError('GITHUB_PAT_ONLY', 409, 'Chỉ kết nối bằng token cá nhân mới dùng đường dẫn webhook riêng');
  }
  return { webhookUrl: await setHook(deps, scope, source.connectionId, source.provider) };
}

export async function listGitAccountRepos(
  deps: Pick<GitAccountDeps, 'runtime' | 'github' | 'failure'>,
  scope: Scope,
  connectionId: string,
): Promise<{ repos: GithubAvailableRepo[] }> {
  const source = await accountSource(deps, scope, connectionId);
  if (source.provider !== 'github_app') return { repos: [...source.repos] };
  if (!deps.github?.hasAppCredentials) {
    throw new DomainError('GITHUB_APP_NOT_CONFIGURED', 503, 'Máy chủ chưa cấu hình GitHub App');
  }
  const repos = await deps.github.listInstallationRepos(source.externalAccountId).catch((error: unknown) => {
    throw deps.failure(error);
  });
  return {
    repos: repos.map((r) => ({
      provider: 'github' as const,
      githubRepoId: r.githubRepoId,
      externalRepoId: r.githubRepoId,
      repoFullName: r.repoFullName,
      defaultBranch: r.defaultBranch,
      privateRepo: r.privateRepo,
    })),
  };
}

// The repository a project picked, as the account lists it now: a name, branch or id the browser sent is never stored as it came.
export async function pickedGitAccountRepo(
  deps: Pick<GitAccountDeps, 'runtime' | 'github' | 'failure'>,
  scope: Scope,
  connectionId: string,
  externalRepoId: string,
): Promise<{ externalRepoId: string; repoFullName: string; defaultBranch: string }> {
  const { repos } = await listGitAccountRepos(deps, scope, connectionId);
  const repo = repos.find((r) => (r.externalRepoId ?? r.githubRepoId) === externalRepoId);
  if (!repo) throw new DomainError('GITHUB_NOT_FOUND', 404, 'Tài khoản Git này không còn truy cập được kho mã nguồn đã chọn');
  return { externalRepoId, repoFullName: repo.repoFullName, defaultBranch: repo.defaultBranch };
}

// The installation a GitHub sign-in may connect: the one GitHub named, only if this person can reach it, else their only one.
export function pickAuthorizedInstallation(userInstallations: readonly GithubUserInstallation[], requested: string | undefined): string {
  if (requested) {
    if (!userInstallations.some((inst) => inst.installationId === requested)) {
      throw new DomainError(
        'GITHUB_INSTALLATION_NOT_AUTHORIZED',
        403,
        'Tài khoản GitHub vừa xác thực không có quyền trên bản cài đặt GitHub App này',
      );
    }
    return requested;
  }
  const only = userInstallations[0];
  if (!only) {
    throw new DomainError(
      'GITHUB_NO_INSTALLATIONS',
      422,
      'Tài khoản GitHub này chưa cài đặt ứng dụng Ludy trên tài khoản hoặc tổ chức nào',
    );
  }
  if (userInstallations.length > 1) {
    throw new DomainError(
      'GITHUB_MULTIPLE_INSTALLATIONS',
      422,
      'Tài khoản GitHub đang có nhiều bản cài đặt; hãy chọn cụ thể một bản cài đặt trên GitHub rồi thử lại',
    );
  }
  return only.installationId;
}
