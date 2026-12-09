// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for GitLab.com and Bitbucket Cloud clients, constant-time verifiers, URL canonicalizers, and webhook parsers (#7031).
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalBitbucketItemUrl,
  canonicalGitlabItemUrl,
  canonicalGitlabPipelineUrl,
  createBitbucketClient,
  createGitlabClient,
  isAllowedBitbucketWebhookEvent,
  isAllowedGitlabWebhookEvent,
  parseBitbucketItemUrl,
  parseBitbucketWebhookPayload,
  parseGitlabItemUrl,
  parseGitlabWebhookPayload,
  sanitizeGitDetailsUrl,
  verifyBitbucketWebhookSignature,
  verifyGitlabWebhookToken,
} from '../src/index.ts';

function signHmac(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

describe('GitLab URL canonicalization, token verification, and webhook parsing', () => {
  it('canonicalizes and parses GitLab URLs including nested subgroups', () => {
    const parsedMr = parseGitlabItemUrl('https://gitlab.com/acme/platform/backend/api/-/merge_requests/42?tab=diffs#note_1');
    expect(parsedMr).toEqual({
      provider: 'gitlab',
      repoFullName: 'acme/platform/backend/api',
      kind: 'pull_request',
      externalNumber: 42,
      canonicalUrl: 'https://gitlab.com/acme/platform/backend/api/-/merge_requests/42',
    });

    const parsedIssue = parseGitlabItemUrl('https://gitlab.com/acme/web/-/issues/7');
    expect(parsedIssue).toEqual({
      provider: 'gitlab',
      repoFullName: 'acme/web',
      kind: 'issue',
      externalNumber: 7,
      canonicalUrl: 'https://gitlab.com/acme/web/-/issues/7',
    });

    expect(canonicalGitlabItemUrl('acme/sub/repo', 'pull_request', 12)).toBe(
      'https://gitlab.com/acme/sub/repo/-/merge_requests/12',
    );
    expect(parseGitlabItemUrl('https://evil.example/acme/web/-/issues/7')).toBeNull();
    expect(parseGitlabItemUrl('https://gitlab.com/acme/../web/-/issues/7')).toBeNull();
    expect(parseGitlabItemUrl('https://gitlab.com/acme/web/issues/7')).toBeNull();
  });

  it('verifies X-Gitlab-Token in constant time without length oracle', () => {
    const expected = 'demo-webhook-value';
    expect(verifyGitlabWebhookToken(expected, expected)).toBe(true);
    expect(verifyGitlabWebhookToken('demo-webhook-other', expected)).toBe(false);
    expect(verifyGitlabWebhookToken('short', expected)).toBe(false);
    expect(verifyGitlabWebhookToken(undefined, expected)).toBe(false);
    expect(verifyGitlabWebhookToken('', '')).toBe(false);
  });

  it('parses GitLab Merge Request Hook, Issue Hook, and Push Hook with commit SHA and subgroup path', () => {
    const mrBody = JSON.stringify({
      project: { id: 9001, path_with_namespace: 'acme/platform/api' },
      user: { username: 'linh.dev' },
      object_attributes: {
        iid: 19,
        title: '<b>Closes PROJ-12</b> fix payment webhook',
        description: 'Fixes PROJ-12 cleanly',
        state: 'merged',
        action: 'merge',
        draft: false,
        source_branch: 'feat/PROJ-12-payment',
        url: 'https://gitlab.com/acme/platform/api/-/merge_requests/19',
        updated_at: '2027-05-09T10:00:00Z',
        last_commit: {
          id: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
          message: 'fix: handle retry\n\nDetailed body',
        },
      },
    });
    const mr = parseGitlabWebhookPayload('Merge Request Hook', mrBody);
    expect(mr).toMatchObject({
      provider: 'gitlab',
      eventType: 'pull_request',
      action: 'closed',
      merged: true,
      draft: false,
      externalState: 'merged',
      externalRepoId: '9001',
      repoFullName: 'acme/platform/api',
      number: 19,
      title: 'Closes PROJ-12 fix payment webhook',
      branchName: 'feat/PROJ-12-payment',
      authorLogin: 'linh.dev',
      latestCommitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      latestCommitMessage: 'fix: handle retry',
      externalUrl: 'https://gitlab.com/acme/platform/api/-/merge_requests/19',
    });

    const issueBody = JSON.stringify({
      project: { id: 9001, path_with_namespace: 'acme/platform/api' },
      user: { username: 'an_vn' },
      object_attributes: {
        iid: 8,
        title: 'Bug on invoice export',
        description: 'See PROJ-12',
        state: 'closed',
        action: 'close',
        url: 'https://gitlab.com/acme/platform/api/-/issues/8',
        updated_at: '2027-05-09T10:05:00Z',
      },
    });
    const issue = parseGitlabWebhookPayload('Issue Hook', issueBody);
    expect(issue).toMatchObject({
      provider: 'gitlab',
      eventType: 'issues',
      action: 'closed',
      externalState: 'closed',
      number: 8,
      authorLogin: 'an_vn',
    });

    const pushBody = JSON.stringify({
      ref: 'refs/heads/feat/PROJ-12-payment',
      after: 'deadbeef1234567890abcdef1234567890abcdef',
      user_username: 'linh.dev',
      project: { id: 9001, path_with_namespace: 'acme/platform/api' },
      commits: [
        { id: '1111111', message: 'chore: wip' },
        { id: 'deadbeef1234567890abcdef1234567890abcdef', message: 'feat: PROJ-12 add gitlab sync\nextra line' },
      ],
    });
    const push = parseGitlabWebhookPayload('Push Hook', pushBody);
    expect(push).toMatchObject({
      provider: 'gitlab',
      eventType: 'push',
      externalRepoId: '9001',
      repoFullName: 'acme/platform/api',
      branchName: 'feat/PROJ-12-payment',
      deleted: false,
      latestCommitSha: 'deadbeef1234567890abcdef1234567890abcdef',
      latestCommitMessage: 'feat: PROJ-12 add gitlab sync',
    });
  });

  it('calls GitLab v4 API with URL-encoded nested project paths', async () => {
    const calls: Array<{ method: string; url: string; headers: Readonly<Record<string, string>> }> = [];
    const client = createGitlabClient({
      transport: async (req) => {
        calls.push({ method: req.method, url: req.url, headers: req.headers });
        if (req.url.endsWith('/user')) {
          return { status: 200, body: JSON.stringify({ id: 55, username: 'linh.dev' }) };
        }
        if (req.url.includes('/projects?membership=true')) {
          return {
            status: 200,
            body: JSON.stringify([
              { id: 9001, path_with_namespace: 'acme/platform/api', default_branch: 'main', visibility: 'private' },
            ]),
          };
        }
        if (req.url.includes('/projects/acme%2Fplatform%2Fapi/merge_requests/19')) {
          return {
            status: 200,
            body: JSON.stringify({
              iid: 19,
              title: 'Add webhook',
              state: 'opened',
              draft: false,
              source_branch: 'feat/PROJ-12',
              sha: 'abcdef123456',
              web_url: 'https://gitlab.com/acme/platform/api/-/merge_requests/19',
              author: { username: 'linh.dev' },
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    });

    const summary = await client.inspectPatAndListProjects('test-gitlab-token-0123456789');
    expect(summary.accountId).toBe('55');
    expect(summary.repos).toEqual([
      {
        externalRepoId: '9001',
        repoFullName: 'acme/platform/api',
        defaultBranch: 'main',
        privateRepo: true,
      },
    ]);

    const mr = await client.getIssueOrMr('test-gitlab-token-0123456789', 'acme/platform/api', 'pull_request', 19);
    expect(mr.externalUrl).toBe('https://gitlab.com/acme/platform/api/-/merge_requests/19');
    expect(mr.latestCommitSha).toBe('abcdef123456');
    expect(calls[0]?.headers['private-token']).toBe('test-gitlab-token-0123456789');
  });

  it('parses GitLab MR approval/unapproval review actions and Pipeline Hook CI events with strict URL filtering', () => {
    expect(isAllowedGitlabWebhookEvent('Pipeline Hook')).toBe(true);

    for (const [rawAction, expectedAction, expectedState] of [
      ['approved', 'submitted', 'approved'],
      ['approval', 'submitted', 'approved'],
      ['unapproved', 'dismissed', 'pending'],
      ['unapproval', 'dismissed', 'pending'],
    ] as const) {
      const reviewBody = JSON.stringify({
        project: { id: 9001, path_with_namespace: 'acme/platform/api' },
        user: { username: 'reviewer.gl' },
        object_attributes: {
          iid: 19,
          action: rawAction,
          source_branch: 'feat/PROJ-12-payment',
          url: 'https://gitlab.com/acme/platform/api/-/merge_requests/19',
          updated_at: '2027-05-14T10:00:00Z',
        },
      });
      expect(parseGitlabWebhookPayload('Merge Request Hook', reviewBody)).toEqual({
        provider: 'gitlab',
        eventType: 'pull_request_review',
        action: expectedAction,
        externalRepoId: '9001',
        repoFullName: 'acme/platform/api',
        number: 19,
        reviewState: expectedState,
        branchName: 'feat/PROJ-12-payment',
        externalUrl: 'https://gitlab.com/acme/platform/api/-/merge_requests/19',
        authorLogin: 'reviewer.gl',
        submittedAt: '2027-05-14T10:00:00Z',
      });
    }

    const successPipeline = parseGitlabWebhookPayload(
      'Pipeline Hook',
      JSON.stringify({
        project: { id: 9001, path_with_namespace: 'acme/platform/api' },
        object_attributes: {
          id: 310,
          ref: 'feat/PROJ-12-payment',
          sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
          status: 'success',
          finished_at: '2027-05-14T10:05:00Z',
        },
        merge_request: {
          iid: 19,
          source_branch: 'feat/PROJ-12-payment',
        },
      }),
    );
    expect(successPipeline).toEqual({
      provider: 'gitlab',
      eventType: 'check_suite',
      action: 'completed',
      externalRepoId: '9001',
      repoFullName: 'acme/platform/api',
      pipelineId: 310,
      ciState: 'success',
      ciDetailsUrl: 'https://gitlab.com/acme/platform/api/-/pipelines/310',
      headBranch: 'feat/PROJ-12-payment',
      latestCommitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      pullRequestNumbers: [19],
      updatedAt: '2027-05-14T10:05:00Z',
    });

    for (const [status, expectedCi, expectedAction] of [
      ['pending', 'pending', 'requested'],
      ['running', 'pending', 'requested'],
      ['created', 'pending', 'requested'],
      ['waiting_for_resource', 'pending', 'requested'],
      ['preparing', 'pending', 'requested'],
      ['failed', 'failure', 'completed'],
      ['canceled', 'neutral', 'completed'],
      ['skipped', 'neutral', 'completed'],
    ] as const) {
      const parsed = parseGitlabWebhookPayload(
        'Pipeline Hook',
        JSON.stringify({
          project: { id: 9001, path_with_namespace: 'acme/platform/api' },
          object_attributes: {
            id: 311,
            ref: 'refs/heads/feat/PROJ-12-payment',
            sha: 'deadbeef1234567890abcdef1234567890abcdef',
            status,
            created_at: '2027-05-14T10:06:00Z',
          },
        }),
      );
      expect(parsed).toMatchObject({
        eventType: 'check_suite',
        action: expectedAction,
        ciState: expectedCi,
        headBranch: 'feat/PROJ-12-payment',
        pullRequestNumbers: [],
      });
    }

    // Off-host, cross-provider, credential-bearing, or mismatched pipeline URLs are nulled without breaking CI ingestion.
    for (const badUrl of [
      'https://evil.example/acme/platform/api/-/pipelines/310',
      'https://github.com/acme/platform/actions/runs/310',
      'https://user:pass@gitlab.com/acme/platform/api/-/pipelines/310',
      'https://gitlab.com/other/repo/-/pipelines/310',
      'javascript:alert(1)',
    ]) {
      const parsed = parseGitlabWebhookPayload(
        'Pipeline Hook',
        JSON.stringify({
          project: { id: 9001, path_with_namespace: 'acme/platform/api' },
          object_attributes: {
            id: 310,
            ref: 'feat/PROJ-12-payment',
            sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
            status: 'failed',
            url: badUrl,
          },
        }),
      );
      expect(parsed).toMatchObject({
        eventType: 'check_suite',
        ciState: 'failure',
        ciDetailsUrl: null,
      });
      expect(canonicalGitlabPipelineUrl('acme/platform/api', 310, badUrl)).toBeNull();
    }
  });
});

describe('Bitbucket URL canonicalization, HMAC verification, and webhook parsing', () => {
  it('canonicalizes and parses Bitbucket Cloud URLs', () => {
    const parsedPr = parseBitbucketItemUrl('https://bitbucket.org/acme-team/core-app/pull-requests/15/diff');
    expect(parsedPr).toBeNull();
    const validPr = parseBitbucketItemUrl('https://bitbucket.org/acme-team/core-app/pull-requests/15?w=1');
    expect(validPr).toEqual({
      provider: 'bitbucket',
      repoFullName: 'acme-team/core-app',
      kind: 'pull_request',
      externalNumber: 15,
      canonicalUrl: 'https://bitbucket.org/acme-team/core-app/pull-requests/15',
    });

    expect(canonicalBitbucketItemUrl('acme-team/core-app', 'issue', 3)).toBe(
      'https://bitbucket.org/acme-team/core-app/issues/3',
    );
    expect(parseBitbucketItemUrl('https://evil.example/acme-team/core-app/issues/3')).toBeNull();
  });

  it('verifies X-Hub-Signature HMAC-SHA256 in constant time', () => {
    const body = '{"pullrequest":{"id":15}}';
    const sig = signHmac(body, 'bb-webhook-secret-999');
    expect(verifyBitbucketWebhookSignature(sig, body, 'bb-webhook-secret-999')).toBe(true);
    expect(verifyBitbucketWebhookSignature(sig, `${body} `, 'bb-webhook-secret-999')).toBe(false);
    expect(verifyBitbucketWebhookSignature('sha256=bad', body, 'bb-webhook-secret-999')).toBe(false);
    expect(verifyBitbucketWebhookSignature(undefined, body, 'bb-webhook-secret-999')).toBe(false);
  });

  it('parses Bitbucket PR, Issue, and Push webhook payloads', () => {
    const prBody = JSON.stringify({
      repository: { uuid: '{1111-2222-3333}', full_name: 'acme-team/core-app' },
      actor: { nickname: 'minh_bb' },
      pullrequest: {
        id: 15,
        title: 'Fixes PROJ-99 Bitbucket sync',
        description: 'Ready to merge',
        state: 'MERGED',
        updated_on: '2027-05-09T11:00:00Z',
        author: { nickname: 'minh_bb' },
        links: { html: { href: 'https://bitbucket.org/acme-team/core-app/pull-requests/15' } },
        source: {
          branch: { name: 'feat/PROJ-99-bb' },
          commit: { hash: '0123456789abcdef', message: 'feat: PROJ-99 bitbucket' },
        },
      },
    });
    const pr = parseBitbucketWebhookPayload('pullrequest:fulfilled', prBody);
    expect(pr).toMatchObject({
      provider: 'bitbucket',
      eventType: 'pull_request',
      action: 'closed',
      merged: true,
      externalState: 'merged',
      externalRepoId: '1111-2222-3333',
      repoFullName: 'acme-team/core-app',
      number: 15,
      branchName: 'feat/PROJ-99-bb',
      authorLogin: 'minh_bb',
      latestCommitSha: '0123456789abcdef',
      latestCommitMessage: 'feat: PROJ-99 bitbucket',
      externalUrl: 'https://bitbucket.org/acme-team/core-app/pull-requests/15',
    });

    const pushBody = JSON.stringify({
      repository: { uuid: '{1111-2222-3333}', full_name: 'acme-team/core-app' },
      actor: { nickname: 'minh_bb' },
      push: {
        changes: [
          {
            new: {
              type: 'branch',
              name: 'feat/PROJ-99-bb',
              target: { hash: 'fedcba9876543210', message: 'chore: push commit' },
            },
            commits: [{ hash: 'fedcba9876543210', message: 'chore: push commit' }],
          },
        ],
      },
    });
    const push = parseBitbucketWebhookPayload('repo:push', pushBody);
    expect(push).toMatchObject({
      provider: 'bitbucket',
      eventType: 'push',
      externalRepoId: '1111-2222-3333',
      branchName: 'feat/PROJ-99-bb',
      deleted: false,
      latestCommitSha: 'fedcba9876543210',
      latestCommitMessage: 'chore: push commit',
    });
  });

  it('lists workspace repositories via Bitbucket 2.0 API', async () => {
    const client = createBitbucketClient({
      transport: async (req) => {
        expect(req.url).toContain('https://api.bitbucket.org/2.0/repositories/acme-team');
        expect(req.headers.authorization).toBe('Bearer bb_token_1234567890');
        return {
          status: 200,
          body: JSON.stringify({
            values: [
              {
                uuid: '{aaaa-bbbb-cccc}',
                full_name: 'acme-team/core-app',
                mainbranch: { name: 'main' },
                is_private: true,
              },
            ],
          }),
        };
      },
    });
    const res = await client.inspectTokenAndListRepos('bb_token_1234567890', 'acme-team');
    expect(res.workspace).toBe('acme-team');
    expect(res.repos).toEqual([
      {
        externalRepoId: 'aaaa-bbbb-cccc',
        repoFullName: 'acme-team/core-app',
        defaultBranch: 'main',
        privateRepo: true,
      },
    ]);
  });

  it('parses Bitbucket PR review events, commit status events, and filters external/spoofed CI URLs', () => {
    for (const evt of [
      'pullrequest:approved',
      'pullrequest:unapproved',
      'pullrequest:changes_request_created',
      'pullrequest:changes_request_removed',
      'repo:commit_status_created',
      'repo:commit_status_updated',
    ]) {
      expect(isAllowedBitbucketWebhookEvent(evt)).toBe(true);
    }

    for (const [evt, expectedAction, expectedReview] of [
      ['pullrequest:approved', 'submitted', 'approved'],
      ['pullrequest:unapproved', 'dismissed', 'pending'],
      ['pullrequest:changes_request_created', 'submitted', 'changes_requested'],
      ['pullrequest:changes_request_removed', 'dismissed', 'pending'],
    ] as const) {
      const reviewPayload = JSON.stringify({
        repository: { uuid: '{1111-2222-3333}', full_name: 'acme-team/core-app' },
        actor: { nickname: 'rev_bb' },
        approval: evt === 'pullrequest:approved' ? { date: '2027-05-14T11:00:00Z', user: { nickname: 'rev_bb' } } : undefined,
        changes_request:
          evt === 'pullrequest:changes_request_created'
            ? { date: '2027-05-14T11:05:00Z', user: { nickname: 'lead_bb' } }
            : undefined,
        pullrequest: {
          id: 15,
          updated_on: '2027-05-14T11:02:00Z',
          links: { html: { href: 'https://bitbucket.org/acme-team/core-app/pull-requests/15' } },
          source: { branch: { name: 'feat/PROJ-99-bb' } },
        },
      });
      const parsed = parseBitbucketWebhookPayload(evt, reviewPayload);
      expect(parsed).toMatchObject({
        provider: 'bitbucket',
        eventType: 'pull_request_review',
        action: expectedAction,
        externalRepoId: '1111-2222-3333',
        repoFullName: 'acme-team/core-app',
        number: 15,
        reviewState: expectedReview,
        branchName: 'feat/PROJ-99-bb',
        externalUrl: 'https://bitbucket.org/acme-team/core-app/pull-requests/15',
      });
    }

    for (const [state, expectedCi, expectedAction] of [
      ['INPROGRESS', 'pending', 'requested'],
      ['SUCCESSFUL', 'success', 'completed'],
      ['FAILED', 'failure', 'completed'],
      ['STOPPED', 'failure', 'completed'],
    ] as const) {
      const parsed = parseBitbucketWebhookPayload(
        'repo:commit_status_created',
        JSON.stringify({
          repository: { uuid: '{1111-2222-3333}', full_name: 'acme-team/core-app' },
          commit_status: {
            state,
            refname: 'feat/PROJ-99-bb',
            url: 'https://bitbucket.org/acme-team/core-app/pipelines/results/42',
            updated_on: '2027-05-14T11:20:00Z',
            commit: { hash: '0123456789abcdef' },
          },
        }),
      );
      expect(parsed).toEqual({
        provider: 'bitbucket',
        eventType: 'check_suite',
        action: expectedAction,
        externalRepoId: '1111-2222-3333',
        repoFullName: 'acme-team/core-app',
        ciState: expectedCi,
        ciDetailsUrl: 'https://bitbucket.org/acme-team/core-app/pipelines/results/42',
        headBranch: 'feat/PROJ-99-bb',
        latestCommitSha: '0123456789abcdef',
        pullRequestNumbers: [],
        updatedAt: '2027-05-14T11:20:00Z',
      });
    }

    // Third-party CI links (Jenkins/CircleCI) and spoofed/cross-provider URLs omit ciDetailsUrl while preserving ciState.
    for (const externalUrl of [
      'https://ci.jenkins.example/job/core-app/42',
      'https://github.com/acme-team/core-app/actions/runs/42',
      'https://user:secret@bitbucket.org/acme-team/core-app/pipelines/results/42',
      'javascript:alert(1)',
    ]) {
      const parsed = parseBitbucketWebhookPayload(
        'repo:commit_status_updated',
        JSON.stringify({
          repository: { uuid: '{1111-2222-3333}', full_name: 'acme-team/core-app' },
          commit_status: {
            state: 'SUCCESSFUL',
            refname: null,
            url: externalUrl,
            created_on: '2027-05-14T11:25:00Z',
            commit: { hash: '0123456789abcdef' },
          },
        }),
      );
      expect(parsed).toMatchObject({
        eventType: 'check_suite',
        ciState: 'success',
        ciDetailsUrl: null,
        headBranch: null,
        latestCommitSha: '0123456789abcdef',
      });
    }

    expect(sanitizeGitDetailsUrl('https://github.com/acme/web/actions/runs/1', 'github')).toBe(
      'https://github.com/acme/web/actions/runs/1',
    );
    expect(sanitizeGitDetailsUrl('https://gitlab.com/acme/web/-/pipelines/1', 'github')).toBeNull();
    expect(sanitizeGitDetailsUrl('https://bitbucket.org/acme/web/pipelines/results/1', 'bitbucket')).toBe(
      'https://bitbucket.org/acme/web/pipelines/results/1',
    );
    expect(sanitizeGitDetailsUrl('https://bitbucket.org/acme/web/pipelines/results/1 with space', 'bitbucket')).toBeNull();
    expect(sanitizeGitDetailsUrl(`https://gitlab.com/acme/${'a'.repeat(2050)}`, 'gitlab')).toBeNull();
  });
});
