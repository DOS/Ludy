// SPDX-License-Identifier: AGPL-3.0-only
// Organization-level Git accounts (#14106): the repository list kept with a token's connection, and who owns a connection.
import { describe, expect, it } from 'vitest';
import {
  decodeGitRepoScopes,
  gitAccountProjectId,
  encodeGitRepoScopes,
  isOrgGitAccount,
  isProjectOwnedGitAccount,
  zGitAccountConnectRpcInput,
} from '../src/projects-github.ts';

const PROJECT_ID = '00000000-0000-4000-8000-000000000011';

describe('organization Git accounts (#14106)', () => {
  it('keeps repository names through encode and decode, within the limits of connection scopes', () => {
    const scopes = encodeGitRepoScopes([{ id: '9001', repoFullName: 'acme/platform/api', defaultBranch: 'main', privateRepo: true }]);
    expect(decodeGitRepoScopes('gitlab', scopes)).toEqual([
      { provider: 'gitlab', githubRepoId: '9001', externalRepoId: '9001', repoFullName: 'acme/platform/api', defaultBranch: 'main', privateRepo: true },
    ]);
    const many = encodeGitRepoScopes(
      Array.from({ length: 150 }, (_, i) => ({ id: String(i + 1), repoFullName: `acme/r${i}`, defaultBranch: 'main', privateRepo: false })),
    );
    expect(many).toHaveLength(100);
    expect(encodeGitRepoScopes([{ id: '1', repoFullName: `acme/${'x'.repeat(200)}`, defaultBranch: 'main', privateRepo: false }])).toEqual([]);
  });

  it('ignores scopes that are not a repository', () => {
    expect(decodeGitRepoScopes('github', ['repo', '{"a":1}', '[]', '["1","not a repo","main",0]'])).toEqual([]);
  });

  it('tells a shared account from one project own connection', () => {
    expect(isOrgGitAccount('701')).toBe(true);
    expect(isOrgGitAccount(`701:${PROJECT_ID}`)).toBe(false);
    expect(isOrgGitAccount(null)).toBe(false);
    expect(isProjectOwnedGitAccount(`701:${PROJECT_ID}`, PROJECT_ID)).toBe(true);
    expect(isProjectOwnedGitAccount('701', PROJECT_ID)).toBe(false);
    expect(gitAccountProjectId(`701:${PROJECT_ID}`)).toBe(PROJECT_ID);
    expect(gitAccountProjectId('701')).toBeNull();
  });

  it('asks for a workspace for Bitbucket only', () => {
    const base = { accessToken: 'token-0123456789', webhookSecret: 'secret-0123' };
    expect(zGitAccountConnectRpcInput.safeParse({ ...base, provider: 'gitlab' }).success).toBe(true);
    expect(zGitAccountConnectRpcInput.safeParse({ ...base, provider: 'bitbucket' }).success).toBe(false);
    expect(zGitAccountConnectRpcInput.safeParse({ ...base, provider: 'bitbucket', workspace: 'acme-team' }).success).toBe(true);
    expect(zGitAccountConnectRpcInput.safeParse({ ...base, provider: 'github', workspace: 'acme' }).success).toBe(false);
  });
});
