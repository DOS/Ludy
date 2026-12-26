// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for prebuilt Vercel deploy reliability (#11932): last-successful-deploy diffing,
// ancestor-skip ordering guard, deployment status handling, and scheduled web freshness evaluation.
import { describe, expect, it, vi } from 'vitest';
import {
  APPS,
  Refusal,
  decideDeployOrder,
  deploymentSucceeded,
  deploymentTask,
  evaluateFreshness,
  firstParentCommits,
  gitFreshnessDiff,
  parseProjects,
  plan,
} from '../deploy/vercel-prebuilt.mjs';

const SHA_C0 = '0'.repeat(39) + '1';
const SHA_C1 = '1'.repeat(40);
const SHA_C2 = '2'.repeat(40);
const SHA_C3 = '3'.repeat(40);

const projects = parseProjects(
  JSON.stringify({
    orgId: 'team_TESTORG0001',
    web: { projectId: 'prj_TESTWEB0001', productionDomain: 'landing.example.com', previewAlias: 'beta.example.com' },
    app: { projectId: 'prj_TESTAPP0001', productionDomain: 'app.example.com', previewAlias: 'beta-app.example.com' },
  }),
);

type Matrix = { include: { app: string; deploy_target: string; deployable: boolean; environment: string }[] };
const deploys = (out: { deploy_matrix: string }): string[] => (JSON.parse(out.deploy_matrix) as Matrix).include.map((e) => e.app);

describe('last-successful-deploy diff (#11932)', () => {
  it('rebuilds an app whose previous deploy failed even when the next push touches unrelated files', () => {
    // C1 touched apps/app/src/main.tsx and failed to deploy; C2 only touched docs/readme.md.
    const changedFilesFor = vi.fn((base: string, head: string) => {
      if (base === SHA_C0 && head === SHA_C2) return ['apps/app/src/main.tsx', 'docs/readme.md'];
      if (base === SHA_C1 && head === SHA_C2) return ['docs/readme.md'];
      return [];
    });

    const out = plan({
      event: 'push',
      ref: 'refs/heads/dev',
      sha: SHA_C2,
      before: SHA_C1,
      betaEnabled: 'true',
      projects,
      lastDeployedShas: { web: SHA_C1, app: SHA_C0 },
      changedFilesFor,
    });

    expect(deploys(out)).toEqual(['app']);
    expect(changedFilesFor).toHaveBeenCalledWith(SHA_C0, SHA_C2);
    expect(changedFilesFor).toHaveBeenCalledWith(SHA_C1, SHA_C2);
  });

  it('includes changes from a dropped pending run under concurrency by diffing from the last deployed commit', () => {
    // C1 deployed, C2 (touching apps/web) was dropped by concurrency, C3 touched only docs.
    const changedFilesFor = vi.fn((base: string, head: string) => {
      if (base === SHA_C1 && head === SHA_C3) return ['apps/web/app/page.tsx', 'docs/note.md'];
      if (base === SHA_C2 && head === SHA_C3) return ['docs/note.md'];
      return [];
    });

    const out = plan({
      event: 'push',
      ref: 'refs/heads/main',
      sha: SHA_C3,
      before: SHA_C2,
      prodEnabled: 'true',
      projects,
      lastDeployedShas: { web: SHA_C1 },
      changedFilesFor,
    });

    expect(deploys(out)).toEqual(['web']);
  });

  it('skips an app when its last deployed commit already equals sha without running git diff', () => {
    const changedFilesFor = vi.fn(() => ['apps/app/src/main.tsx', 'apps/web/app/page.tsx']);

    const out = plan({
      event: 'push',
      ref: 'refs/heads/dev',
      sha: SHA_C2,
      before: SHA_C1,
      betaEnabled: 'true',
      projects,
      lastDeployedShas: { web: SHA_C2, app: SHA_C2 },
      changedFilesFor,
    });

    expect(deploys(out)).toEqual([]);
    expect(out.has_builds).toBe('false');
    expect(changedFilesFor).not.toHaveBeenCalled();
  });

  it('builds to establish a baseline when deployment history has no successful record yet (null)', () => {
    const changedFilesFor = vi.fn(() => ['docs/readme.md']);

    const out = plan({
      event: 'push',
      ref: 'refs/heads/dev',
      sha: SHA_C2,
      before: SHA_C1,
      betaEnabled: 'true',
      projects,
      lastDeployedShas: { web: SHA_C1, app: null },
      changedFilesFor,
    });

    // web has baseline SHA_C1 and no web changes -> skipped; app has no baseline yet -> built.
    expect(deploys(out)).toEqual(['app']);
  });

  it('falls back to before..sha when lastDeployedShas is not provided (offline/local)', () => {
    const changedFilesFor = vi.fn((base: string, head: string) => {
      if (base === SHA_C1 && head === SHA_C2) return ['apps/web/app/page.tsx'];
      return [];
    });

    const out = plan({
      event: 'push',
      ref: 'refs/heads/dev',
      sha: SHA_C2,
      before: SHA_C1,
      betaEnabled: 'true',
      projects,
      changedFilesFor,
    });

    expect(deploys(out)).toEqual(['web']);
    expect(changedFilesFor).toHaveBeenCalledTimes(1);
    expect(changedFilesFor).toHaveBeenCalledWith(SHA_C1, SHA_C2);
  });

  it('rebuilds on an exact revert C after deploy B went live and failed its smoke check (lastAttemptFailed -> undefined)', () => {
    // A (C0) succeeded; B (C1) went live and failed smoke check (recorded failure -> lastDeployedShas.web = undefined);
    // C (C2) reverts B so A..C has an empty diff. plan must still rebuild web so B does not stay live.
    const changedFilesFor = vi.fn(() => []);
    const out = plan({
      event: 'push',
      ref: 'refs/heads/main',
      sha: SHA_C2,
      before: SHA_C1,
      prodEnabled: 'true',
      projects,
      lastDeployedShas: { web: undefined },
      changedFilesFor,
    });
    expect(deploys(out)).toEqual(['web']);
  });

  it('fails open (builds the app) when last-deployed lookup errored (undefined) or diff could not be read', () => {
    const outLookupErr = plan({
      event: 'push',
      ref: 'refs/heads/dev',
      sha: SHA_C2,
      before: SHA_C1,
      betaEnabled: 'true',
      projects,
      lastDeployedShas: { web: SHA_C2, app: undefined },
      changedFilesFor: () => [],
    });
    expect(deploys(outLookupErr)).toEqual(['app']);

    const outDiffErr = plan({
      event: 'push',
      ref: 'refs/heads/dev',
      sha: SHA_C2,
      before: SHA_C1,
      betaEnabled: 'true',
      projects,
      lastDeployedShas: { web: SHA_C0, app: SHA_C2 },
      changedFilesFor: () => null,
    });
    expect(deploys(outDiffErr)).toEqual(['web']);
  });
});

describe('ancestor guard (decideDeployOrder)', () => {
  it('skips when the commit to deploy is a strict ancestor of the live commit (relation = ahead)', () => {
    expect(decideDeployOrder({ sha: SHA_C1, liveSha: SHA_C2, relation: 'ahead' })).toEqual({
      deploy: false,
      action: 'skip',
      reason: 'ancestor-of-live',
    });
    // Even on workflow_dispatch (allowSameSha: true), an older ancestor must never overwrite a newer live commit.
    expect(decideDeployOrder({ sha: SHA_C1, liveSha: SHA_C2, relation: 'ahead', allowSameSha: true })).toEqual({
      deploy: false,
      action: 'skip',
      reason: 'ancestor-of-live',
    });
  });

  it('allows an intentional rollback on release when release HEAD is sha, and skips stale release runs when HEAD moved away', () => {
    expect(decideDeployOrder({ sha: SHA_C1, liveSha: SHA_C2, relation: 'ahead', allowRollback: true, releaseHeadSha: SHA_C1 })).toEqual({
      deploy: true,
      action: 'deploy',
      reason: 'release-branch-rollback',
    });
    // After rolling release back to C1, re-running the old C2 workflow must not re-deploy C2.
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C1, relation: 'behind', releaseHeadSha: SHA_C1 })).toEqual({
      deploy: false,
      action: 'skip',
      reason: 'not-release-head',
    });
  });

  it('deploys when the commit is newer than live (behind), diverged, unknown, or no live deploy exists', () => {
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C1, relation: 'behind' })).toEqual({
      deploy: true,
      action: 'deploy',
      reason: 'newer-than-live',
    });
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C1, relation: 'diverged' })).toEqual({
      deploy: true,
      action: 'deploy',
      reason: 'diverged-from-live',
    });
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C1, relation: 'unknown' })).toEqual({
      deploy: true,
      action: 'deploy',
      reason: 'live-commit-unknown',
    });
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: null, relation: 'unknown' })).toEqual({
      deploy: true,
      action: 'deploy',
      reason: 'no-live-deployment',
    });
  });

  it('uses verify-only for identical sha on push (re-verifies and records) and deploys on workflow_dispatch', () => {
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C2, relation: 'identical', allowSameSha: false })).toEqual({
      deploy: false,
      action: 'verify-only',
      reason: 'already-live',
    });
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C2, relation: 'identical', allowSameSha: true })).toEqual({
      deploy: true,
      action: 'deploy',
      reason: 'same-sha-allowed',
    });
  });

  it('refuses invalid shas or unexpected comparison statuses', () => {
    expect(() => decideDeployOrder({ sha: 'bad', liveSha: SHA_C1, relation: 'behind' })).toThrow(Refusal);
    expect(() => decideDeployOrder({ sha: SHA_C1, liveSha: 'bad', relation: 'behind' })).toThrow(Refusal);
    expect(() => decideDeployOrder({ sha: SHA_C1, liveSha: SHA_C2, relation: 'bogus' })).toThrow(Refusal);
  });
});

describe('deployment status & first-parent helpers', () => {
  it('treats a deployment as succeeded even after another app deploy marked it inactive', () => {
    expect(deploymentSucceeded([{ state: 'inactive' }, { state: 'success' }])).toBe(true);
    expect(deploymentSucceeded([{ state: 'success' }])).toBe(true);
    expect(deploymentSucceeded([{ state: 'inactive' }, { state: 'failure' }])).toBe(false);
    expect(deploymentSucceeded([{ state: 'failure' }, { state: 'success' }])).toBe(false);
    expect(deploymentSucceeded([])).toBe(false);
  });

  it('walks only the first-parent chain for merge commits', () => {
    const devCommit = { sha: SHA_C1, parents: [{ sha: SHA_C0 }] };
    const mergeCommit = { sha: SHA_C2, parents: [{ sha: SHA_C0 }, { sha: SHA_C1 }] };
    const chain = firstParentCommits([devCommit, mergeCommit], SHA_C2, SHA_C0);
    expect(chain.map((c: { sha: string }) => c.sha)).toEqual([SHA_C2]);
  });

  it('uses distinct GitHub Deployment task names per app and target', () => {
    const tasks = new Set([
      deploymentTask('web', 'preview'),
      deploymentTask('app', 'preview'),
      deploymentTask('web', 'production'),
      deploymentTask('app', 'production'),
    ]);
    expect(tasks.size).toBe(4);
  });
});

describe('freshness evaluation (evaluateFreshness)', () => {
  it('fails when the live host is unreachable', () => {
    const res = evaluateFreshness({
      app: 'app',
      branch: 'dev',
      host: 'beta-app.ludy.vn',
      httpOk: false,
      httpStatus: 503,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('host-unreachable');
  });

  it('fails when the latest push deploy failed unless this app recorded a newer successful deployment', () => {
    const res = evaluateFreshness({
      app: 'web',
      branch: 'main',
      host: 'ludy.vn',
      httpOk: true,
      httpStatus: 200,
      latestPushRun: { id: 100, conclusion: 'failure', htmlUrl: 'https://github.com/DOS/Ludy/actions/runs/100', updatedAt: '2026-12-22T17:57:00Z' },
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('latest-deploy-failed');

    const recovered = evaluateFreshness({
      app: 'web',
      branch: 'main',
      host: 'ludy.vn',
      httpOk: true,
      httpStatus: 200,
      latestPushRun: { id: 100, conclusion: 'failure', htmlUrl: 'https://github.com/DOS/Ludy/actions/runs/100', updatedAt: '2026-12-22T17:57:00Z' },
      lastDeployedAt: '2026-12-22T23:35:00Z',
      deployedSha: SHA_C2,
      branchHeadSha: SHA_C2,
    });
    expect(recovered.ok).toBe(true);
    expect(recovered.reason).toBe('up-to-date');
  });

  it('ignores concurrency-cancelled push runs', () => {
    const res = evaluateFreshness({
      app: 'app',
      branch: 'dev',
      host: 'beta-app.ludy.vn',
      httpOk: true,
      httpStatus: 200,
      latestPushRun: { id: 101, conclusion: 'cancelled', updatedAt: '2026-12-22T18:00:00Z' },
      deployedSha: SHA_C2,
      branchHeadSha: SHA_C2,
    });
    expect(res.ok).toBe(true);
  });

  it('allows a fresh in_progress deploy during overlapping freshness checks and fails once expired', () => {
    const inFlight = evaluateFreshness({
      app: 'app',
      branch: 'dev',
      host: 'beta-app.ludy.vn',
      httpOk: true,
      httpStatus: 200,
      latestAttemptState: 'in_progress',
      latestAttemptAgeSeconds: 300,
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      undeployedFiles: ['apps/app/src/main.tsx'],
      oldestUndeployedTouchAgeSeconds: 300,
      maxLagSeconds: 7200,
    });
    expect(inFlight.ok).toBe(true);
    expect(inFlight.reason).toBe('within-grace-window');

    const expired = evaluateFreshness({
      app: 'app',
      branch: 'dev',
      host: 'beta-app.ludy.vn',
      httpOk: true,
      httpStatus: 200,
      latestAttemptState: 'in_progress',
      latestAttemptAgeSeconds: 1800,
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      undeployedFiles: ['apps/app/src/main.tsx'],
      oldestUndeployedTouchAgeSeconds: 1800,
      maxLagSeconds: 7200,
    });
    expect(expired.ok).toBe(false);
    expect(expired.reason).toBe('latest-deploy-failed');
  });

  it('fails freshness when the newest deploy attempt for this app failed even if A..C diff is empty after a revert', () => {
    const res = evaluateFreshness({
      app: 'web',
      branch: 'main',
      host: 'ludy.vn',
      httpOk: true,
      httpStatus: 200,
      lastAttemptFailed: true,
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      undeployedFiles: [],
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('latest-deploy-failed');
  });

  it('does not fail an app with no undeployed changes when the other app failed in a push run', () => {
    const res = evaluateFreshness({
      app: 'app',
      branch: 'dev',
      host: 'beta-app.ludy.vn',
      httpOk: true,
      httpStatus: 200,
      latestPushRun: {
        id: 201,
        conclusion: 'failure',
        startedAt: '2026-12-22T18:00:00Z',
        updatedAt: '2026-12-22T18:05:00Z',
      },
      lastDeployedAt: '2026-12-22T10:00:00Z',
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      undeployedFiles: ['apps/web/app/page.tsx'],
    });
    expect(res.ok).toBe(true);
    expect(res.reason).toBe('no-app-changes');
  });

  it('does not fail an up-to-date app when the other app failed in the same matrix push run', () => {
    const res = evaluateFreshness({
      app: 'app',
      branch: 'dev',
      host: 'beta-app.ludy.vn',
      httpOk: true,
      httpStatus: 200,
      latestPushRun: {
        id: 200,
        conclusion: 'failure',
        startedAt: '2026-12-22T18:00:00Z',
        updatedAt: '2026-12-22T18:05:00Z',
      },
      lastDeployedAt: '2026-12-22T18:03:00Z',
      deployedSha: SHA_C2,
      branchHeadSha: SHA_C2,
    });
    expect(res.ok).toBe(true);
    expect(res.reason).toBe('up-to-date');
  });

  it('handles large promotions (>250 commits inside grace window and >300 unrelated files) via gitFreshnessDiff', () => {
    const now = 1_800_000_000;
    const recentMergeEpoch = now - 600; // 10 minutes ago (inside 2h grace window)

    // 350 unrelated files that do not touch web -> no-app-changes, even above GitHub Compare's 300-file cap.
    const unrelated350 = Array.from({ length: 350 }, (_, i) => `modules/crm/file-${i}.ts`).join('\0');
    const diffUnrelated = gitFreshnessDiff({
      spec: APPS.web,
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      nowEpochSeconds: now,
      exec: (_cmd: string, args: string[]) => (args[0] === 'diff' ? unrelated350 : ''),
    });
    expect(diffUnrelated.oldestUndeployedTouchAgeSeconds).toBeNull();
    const resUnrelated = evaluateFreshness({
      app: 'web',
      branch: 'main',
      host: 'ludy.vn',
      httpOk: true,
      httpStatus: 200,
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      undeployedFiles: diffUnrelated.undeployedFiles,
      oldestUndeployedTouchAgeSeconds: diffUnrelated.oldestUndeployedTouchAgeSeconds,
      maxLagSeconds: 7200,
    });
    expect(resUnrelated.ok).toBe(true);
    expect(resUnrelated.reason).toBe('no-app-changes');

    // Large promotion touching web that merged 10 minutes ago -> within-grace-window, not false red.
    const diffRecentWeb = gitFreshnessDiff({
      spec: APPS.web,
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      nowEpochSeconds: now,
      exec: (_cmd: string, args: string[]) =>
        args[0] === 'diff' ? `${unrelated350}\0apps/web/app/page.tsx` : `${SHA_C2}\t${recentMergeEpoch}\n`,
    });
    expect(diffRecentWeb.oldestUndeployedTouchAgeSeconds).toBe(600);
    const resRecentWeb = evaluateFreshness({
      app: 'web',
      branch: 'main',
      host: 'ludy.vn',
      httpOk: true,
      httpStatus: 200,
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      undeployedFiles: diffRecentWeb.undeployedFiles,
      oldestUndeployedTouchAgeSeconds: diffRecentWeb.oldestUndeployedTouchAgeSeconds,
      maxLagSeconds: 7200,
    });
    expect(resRecentWeb.ok).toBe(true);
    expect(resRecentWeb.reason).toBe('within-grace-window');
  });

  it('fails when undeployed app changes lag beyond 2 hours and passes when within grace or unrelated', () => {
    const stale = evaluateFreshness({
      app: 'app',
      branch: 'dev',
      host: 'beta-app.ludy.vn',
      httpOk: true,
      httpStatus: 200,
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      undeployedFiles: ['apps/app/src/main.tsx'],
      oldestUndeployedTouchAgeSeconds: 7500,
      maxLagSeconds: 7200,
    });
    expect(stale.ok).toBe(false);
    expect(stale.reason).toBe('stale-deployment');

    const withinGrace = evaluateFreshness({
      app: 'app',
      branch: 'dev',
      host: 'beta-app.ludy.vn',
      httpOk: true,
      httpStatus: 200,
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      undeployedFiles: ['apps/app/src/main.tsx'],
      oldestUndeployedTouchAgeSeconds: 1800,
      maxLagSeconds: 7200,
    });
    expect(withinGrace.ok).toBe(true);
    expect(withinGrace.reason).toBe('within-grace-window');

    const unrelated = evaluateFreshness({
      app: 'web',
      branch: 'main',
      host: 'ludy.vn',
      httpOk: true,
      httpStatus: 200,
      deployedSha: SHA_C0,
      branchHeadSha: SHA_C2,
      undeployedFiles: ['apps/kernel/src/http.ts', 'docs/readme.md'],
      oldestUndeployedTouchAgeSeconds: 99_999,
      maxLagSeconds: 7200,
    });
    expect(unrelated.ok).toBe(true);
    expect(unrelated.reason).toBe('no-app-changes');
  });
});
