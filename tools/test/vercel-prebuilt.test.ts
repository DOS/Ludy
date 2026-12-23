// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for prebuilt Vercel deploy reliability (#11932): last-successful-deploy diffing,
// ancestor-skip ordering guard, and scheduled web freshness evaluation.
import { describe, expect, it, vi } from 'vitest';
import {
  Refusal,
  decideDeployOrder,
  deploymentTask,
  evaluateFreshness,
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

  it('falls back to before..sha when no prior deployment is recorded yet (null)', () => {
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
      lastDeployedShas: { web: null, app: null },
      changedFilesFor,
    });

    expect(deploys(out)).toEqual(['web']);
    expect(changedFilesFor).toHaveBeenCalledTimes(1);
    expect(changedFilesFor).toHaveBeenCalledWith(SHA_C1, SHA_C2);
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
      reason: 'ancestor-of-live',
    });
    // Even on workflow_dispatch (allowSameSha: true), an older ancestor must never overwrite a newer live commit.
    expect(decideDeployOrder({ sha: SHA_C1, liveSha: SHA_C2, relation: 'ahead', allowSameSha: true })).toEqual({
      deploy: false,
      reason: 'ancestor-of-live',
    });
  });

  it('deploys when the commit is newer than live (behind), diverged, unknown, or no live deploy exists', () => {
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C1, relation: 'behind' })).toEqual({
      deploy: true,
      reason: 'newer-than-live',
    });
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C1, relation: 'diverged' })).toEqual({
      deploy: true,
      reason: 'diverged-from-live',
    });
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C1, relation: 'unknown' })).toEqual({
      deploy: true,
      reason: 'live-commit-unknown',
    });
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: null, relation: 'unknown' })).toEqual({
      deploy: true,
      reason: 'no-live-deployment',
    });
  });

  it('skips identical sha on push but allows redeploy on workflow_dispatch', () => {
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C2, relation: 'identical', allowSameSha: false })).toEqual({
      deploy: false,
      reason: 'already-live',
    });
    expect(decideDeployOrder({ sha: SHA_C2, liveSha: SHA_C2, relation: 'identical', allowSameSha: true })).toEqual({
      deploy: true,
      reason: 'same-sha-allowed',
    });
  });

  it('refuses invalid shas or unexpected comparison statuses', () => {
    expect(() => decideDeployOrder({ sha: 'bad', liveSha: SHA_C1, relation: 'behind' })).toThrow(Refusal);
    expect(() => decideDeployOrder({ sha: SHA_C1, liveSha: 'bad', relation: 'behind' })).toThrow(Refusal);
    expect(() => decideDeployOrder({ sha: SHA_C1, liveSha: SHA_C2, relation: 'bogus' })).toThrow(Refusal);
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

  it('fails when the latest push deploy failed (e.g. invalid VERCEL_TOKEN) without a newer dispatch recovery', () => {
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
      latestDispatchSuccessAt: '2026-12-22T23:35:00Z',
      deployedSha: SHA_C2,
      branchHeadSha: SHA_C2,
    });
    expect(recovered.ok).toBe(true);
    expect(recovered.reason).toBe('up-to-date');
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
