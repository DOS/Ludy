import { describe, expect, it } from 'vitest';
import { findStale, nextVersions, suggestRenames } from '../ci/migration-order.mjs';
import { fetchPrHeads, rerunDecision, runRecheck, stalePrs, staleSummary } from '../ci/migration-recheck.mjs';

const m = (version: string, name = 'crove_kernel_x') => `supabase/migrations/${version}_${name}.sql`;

describe('migration order check', () => {
  const base = [m('20261017160000'), m('20261018000000'), 'supabase/migrations/README.md'];

  it('passes a PR whose new migration is newer than the base', () => {
    expect(findStale(base, [m('20261018010000')])).toEqual({ newest: '20261018000000', stale: [] });
  });

  it('fails a migration equal to or older than the base newest', () => {
    const added = [m('20261018000000', 'crove_kernel_y'), m('20261017180000'), m('20261018020000')];
    expect(findStale(base, added).stale).toEqual([added[0], added[1]]);
  });

  it('ignores PRs without migrations and files outside the naming rule', () => {
    expect(findStale(base, []).stale).toEqual([]);
    expect(findStale(base, ['supabase/migrations/notes.md']).stale).toEqual([]);
  });

  it('passes anything when the base has no migrations yet', () => {
    expect(findStale([], [m('20200101000000')])).toEqual({ newest: '', stale: [] });
  });

  it('suggests whole hours after a version, across days', () => {
    expect(nextVersions('20261018000000')).toEqual(['20261018010000']);
    expect(nextVersions('20261018023015', 2)).toEqual(['20261018030000', '20261018040000']);
    expect(nextVersions('20261231230000', 2)).toEqual(['20270101000000', '20270101010000']);
  });

  it('suggests renames above the base newest and above every file the PR adds', () => {
    const added = [m('20261017180000', 'crove_kernel_a'), m('20261018000000', 'crove_kernel_b'), m('20261018050000', 'crove_kernel_c')];
    const { newest, stale } = findStale(base, added);
    expect(suggestRenames(newest, added, stale)).toEqual([
      { from: added[0], to: m('20261018060000', 'crove_kernel_a') },
      { from: added[1], to: m('20261018070000', 'crove_kernel_b') },
    ]);
  });
});

describe('migration re-check after the base moves', () => {
  const base = [m('20261018000000'), m('20261018020000')];

  it('picks only the open PRs whose added migrations fell behind', () => {
    const prs = [
      { number: 1, sha: 'a'.repeat(40), added: [m('20261018010000')] },
      { number: 2, sha: 'b'.repeat(40), added: [m('20261018030000')] },
      { number: 3, sha: 'c'.repeat(40), added: [] },
      { number: 4, sha: 'd'.repeat(40), added: [m('20261018020000', 'crove_kernel_y'), m('20261018040000')] },
    ];
    expect(stalePrs(base, prs)).toEqual([
      { number: 1, sha: 'a'.repeat(40), newest: '20261018020000', stale: [m('20261018010000')] },
      { number: 4, sha: 'd'.repeat(40), newest: '20261018020000', stale: [m('20261018020000', 'crove_kernel_y')] },
    ]);
  });

  it('re-runs a finished passing Docs check and leaves the rest alone', () => {
    expect(rerunDecision({ id: 7, status: 'completed', conclusion: 'success' }).action).toBe('rerun');
    expect(rerunDecision({ id: 7, status: 'completed', conclusion: 'cancelled' }).action).toBe('rerun');
    expect(rerunDecision({ id: 7, status: 'completed', conclusion: 'failure' }).action).toBe('skip');
    expect(rerunDecision({ id: 7, status: 'completed', conclusion: 'action_required' }).action).toBe('skip');
    expect(rerunDecision({ id: 7, status: 'in_progress', conclusion: null }).action).toBe('wait');
    expect(rerunDecision({ id: 7, status: 'queued', conclusion: null }).action).toBe('wait');
    expect(rerunDecision(undefined).action).toBe('skip');
  });

  it('names every stale file and the base newest in the fallback check run', () => {
    const pr = { number: 1, sha: 'a'.repeat(40), newest: '20261018020000', stale: [m('20261018010000'), m('20261018000000', 'crove_kernel_y')] };
    const text = staleSummary(pr);
    expect(text).toContain('not newer than 20261018020000');
    expect(text).toContain(`- ${m('20261018010000')}\n- ${m('20261018000000', 'crove_kernel_y')}`);
  });

  it('falls back to per-PR fetch when a batch fetch hits a missing remote ref', () => {
    const calls: string[][] = [];
    const { unavailable, fetchErrors } = fetchPrHeads(
      [{ number: 13076 }, { number: 13081 }, { number: 13082 }],
      (args) => {
        calls.push(args);
        if (args.some((a) => a.includes('refs/pull/13081/head'))) {
          throw new Error("fatal: couldn't find remote ref refs/pull/13081/head");
        }
        return [];
      },
    );

    expect([...unavailable]).toEqual([13081]);
    expect(fetchErrors.size).toBe(0);
    // 1 batch attempt + 3 per-PR fallback attempts.
    expect(calls).toHaveLength(4);
    expect(calls[0]).toContain('+refs/pull/13076/head:refs/remotes/pull/13076/head');
    expect(calls[0]).toContain('+refs/pull/13081/head:refs/remotes/pull/13081/head');
    expect(calls[0]).toContain('+refs/pull/13082/head:refs/remotes/pull/13082/head');
  });

  it('does not retry when the only open PR fails to fetch', () => {
    const calls: string[][] = [];
    const { unavailable, fetchErrors } = fetchPrHeads([{ number: 13081 }], (args) => {
      calls.push(args);
      throw new Error("fatal: couldn't find remote ref refs/pull/13081/head");
    });

    expect([...unavailable]).toEqual([13081]);
    expect(fetchErrors.size).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('marks non-missing-ref fetch errors as failed while still rechecking remaining PRs', async () => {
    const staleSha = '2'.repeat(40);
    const failedSha = '3'.repeat(40);
    const posts: string[][] = [];

    const result = await runRecheck({
      baseBranch: 'dev',
      baseRef: 'HEAD',
      repo: 'DOS/Ludy',
      runGit: (args) => {
        if (args[0] === 'fetch') {
          if (args.some((a) => a.includes('refs/pull/13090/head'))) {
            throw new Error('fatal: unable to access origin: Could not resolve host: github.com');
          }
          return [];
        }
        if (args[0] === 'rev-parse') return [staleSha];
        if (args[0] === 'merge-base') return ['0'.repeat(40)];
        throw new Error(`unexpected git call: ${args.join(' ')}`);
      },
      runGh: (args) => {
        if (args[0] === 'api' && args[1] === '--paginate') {
          return [`13076 ${staleSha}`, `13090 ${failedSha}`].join('\n');
        }
        if (args[0] === 'api' && args[1]?.includes('workflows/docs-check.yml/runs')) {
          return JSON.stringify({ id: 9010, status: 'completed', conclusion: 'success' });
        }
        if (args[0] === 'api' && args[1] === 'repos/DOS/Ludy/actions/runs/9010/jobs') {
          return 'yes';
        }
        if (args[0] === 'api' && args[1] === '-X' && args[2] === 'POST') {
          posts.push(args);
          return '';
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
      },
      listBaseMigrations: () => [m('20270609230000')],
      listAddedMigrations: () => [m('20270609230000', 'ludy_stale')],
    });

    expect(result.failed).toBe(true);
    expect(result.skipped).toEqual(['- PR #13090: fetch FAILED: fatal: unable to access origin: Could not resolve host: github.com; skipped.']);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('repos/DOS/Ludy/actions/runs/9010/rerun');
  });

  it('fails loudly when a transport outage breaks fetching all open PRs', async () => {
    const shaA = '4'.repeat(40);
    const shaB = '5'.repeat(40);

    const result = await runRecheck({
      baseBranch: 'dev',
      baseRef: 'HEAD',
      repo: 'DOS/Ludy',
      runGit: (args) => {
        if (args[0] === 'fetch') {
          throw new Error('fatal: unable to access origin: Could not resolve host: github.com');
        }
        throw new Error(`unexpected git call: ${args.join(' ')}`);
      },
      runGh: (args) => {
        if (args[0] === 'api' && args[1] === '--paginate') {
          return [`13076 ${shaA}`, `13077 ${shaB}`].join('\n');
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
      },
      listBaseMigrations: () => [m('20270609230000')],
      listAddedMigrations: () => [],
    });

    expect(result.failed).toBe(true);
    expect(result.skipped).toEqual([
      '- PR #13076: fetch FAILED: fatal: unable to access origin: Could not resolve host: github.com; skipped.',
      '- PR #13077: fetch FAILED: fatal: unable to access origin: Could not resolve host: github.com; skipped.',
    ]);
  });

  it('rechecks other open PRs and reports a skipped PR when one PR head ref is missing', async () => {
    const staleSha = 'a'.repeat(40);
    const missingSha = 'b'.repeat(40);
    const freshSha = 'c'.repeat(40);
    const posts: string[][] = [];

    const result = await runRecheck({
      baseBranch: 'dev',
      baseRef: 'HEAD',
      repo: 'DOS/Ludy',
      runGit: (args) => {
        if (args[0] === 'fetch') {
          if (args.some((a) => a.includes('refs/pull/13081/head'))) {
            throw new Error("fatal: couldn't find remote ref refs/pull/13081/head");
          }
          return [];
        }
        if (args[0] === 'rev-parse') {
          const ref = args.at(-1);
          if (ref === 'refs/remotes/pull/13076/head') return [staleSha];
          if (ref === 'refs/remotes/pull/13082/head') return [freshSha];
          throw new Error(`fatal: Needed a single revision: ${ref}`);
        }
        if (args[0] === 'merge-base') return ['0'.repeat(40)];
        throw new Error(`unexpected git call: ${args.join(' ')}`);
      },
      runGh: (args) => {
        if (args[0] === 'api' && args[1] === '--paginate') {
          return [`13076 ${staleSha}`, `13081 ${missingSha}`, `13082 ${freshSha}`].join('\n');
        }
        if (args[0] === 'api' && args[1]?.includes('workflows/docs-check.yml/runs')) {
          return JSON.stringify({ id: 9001, status: 'completed', conclusion: 'success' });
        }
        if (args[0] === 'api' && args[1] === 'repos/DOS/Ludy/actions/runs/9001/jobs') {
          return 'yes';
        }
        if (args[0] === 'api' && args[1] === '-X' && args[2] === 'POST') {
          posts.push(args);
          return '';
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
      },
      listBaseMigrations: () => [m('20270609230000', 'ludy_projects_drawing_revisions')],
      listAddedMigrations: (_since, ref) => {
        if (ref === 'refs/remotes/pull/13076/head') return [m('20270609230000', 'ludy_finance_disbursement')];
        if (ref === 'refs/remotes/pull/13082/head') return [m('20270610000000', 'ludy_future_change')];
        return [];
      },
    });

    expect(result.failed).toBe(false);
    expect(result.skipped).toEqual(['- PR #13081: head ref unavailable; skipped.']);
    expect(result.lines).toContain('- PR #13081: head ref unavailable; skipped.');
    expect(result.lines.some((line) => line.startsWith('- PR #13076:') && line.includes('re-run request sent'))).toBe(true);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('repos/DOS/Ludy/actions/runs/9001/rerun');
  });

  it('creates a failing fallback check run for a stale PR in the same batch as a missing ref when re-run fails', async () => {
    const staleSha = 'd'.repeat(40);
    const missingSha = 'e'.repeat(40);
    const posts: string[][] = [];

    const result = await runRecheck({
      baseBranch: 'dev',
      baseRef: 'HEAD',
      repo: 'DOS/Ludy',
      runUrl: 'https://github.com/DOS/Ludy/actions/runs/51907933044',
      runGit: (args) => {
        if (args[0] === 'fetch') {
          if (args.some((a) => a.includes('refs/pull/13081/head'))) {
            throw new Error("fatal: couldn't find remote ref refs/pull/13081/head");
          }
          return [];
        }
        if (args[0] === 'rev-parse') {
          if (args.at(-1) === 'refs/remotes/pull/13076/head') return [staleSha];
          throw new Error('fatal: Needed a single revision');
        }
        if (args[0] === 'merge-base') return ['0'.repeat(40)];
        throw new Error(`unexpected git call: ${args.join(' ')}`);
      },
      runGh: (args) => {
        if (args[0] === 'api' && args[1] === '--paginate') {
          return [`13076 ${staleSha}`, `13081 ${missingSha}`].join('\n');
        }
        if (args[0] === 'api' && args[1]?.includes('workflows/docs-check.yml/runs')) {
          return JSON.stringify({ id: 9002, status: 'completed', conclusion: 'success' });
        }
        if (args[0] === 'api' && args[1] === 'repos/DOS/Ludy/actions/runs/9002/jobs') {
          return 'yes';
        }
        if (args[0] === 'api' && args[1]?.includes('/check-runs?check_name=')) {
          return 'false';
        }
        if (args[0] === 'api' && args[1] === '-X' && args[2] === 'POST') {
          posts.push(args);
          if (args[3] === 'repos/DOS/Ludy/actions/runs/9002/rerun') {
            throw new Error('HTTP 403: re-run refused');
          }
          return '';
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
      },
      listBaseMigrations: () => [m('20270609230000', 'ludy_projects_drawing_revisions')],
      listAddedMigrations: () => [m('20270609230000', 'ludy_finance_disbursement')],
    });

    expect(result.failed).toBe(false);
    expect(result.skipped).toEqual(['- PR #13081: head ref unavailable; skipped.']);
    expect(posts).toHaveLength(2);
    expect(posts[0]).toContain('repos/DOS/Ludy/actions/runs/9002/rerun');
    expect(posts[1]).toContain('repos/DOS/Ludy/check-runs');
    expect(posts[1]).toContain('name=Docs check');
    expect(posts[1]).toContain(`head_sha=${staleSha}`);
    expect(posts[1]).toContain('conclusion=failure');
  });

  it('skips a PR gracefully when rev-parse fails even if fetch did not report it unavailable', async () => {
    const missingSha = 'f'.repeat(40);
    const staleSha = '1'.repeat(40);
    const posts: string[][] = [];

    const result = await runRecheck({
      baseBranch: 'dev',
      baseRef: 'HEAD',
      repo: 'DOS/Ludy',
      runGit: (args) => {
        if (args[0] === 'fetch') return [];
        if (args[0] === 'rev-parse') {
          if (args.at(-1) === 'refs/remotes/pull/13081/head') {
            throw new Error('fatal: Needed a single revision');
          }
          return [staleSha];
        }
        if (args[0] === 'merge-base') return ['0'.repeat(40)];
        throw new Error(`unexpected git call: ${args.join(' ')}`);
      },
      runGh: (args) => {
        if (args[0] === 'api' && args[1] === '--paginate') {
          return [`13081 ${missingSha}`, `13076 ${staleSha}`].join('\n');
        }
        if (args[0] === 'api' && args[1]?.includes('workflows/docs-check.yml/runs')) {
          return JSON.stringify({ id: 9003, status: 'completed', conclusion: 'success' });
        }
        if (args[0] === 'api' && args[1] === 'repos/DOS/Ludy/actions/runs/9003/jobs') {
          return 'yes';
        }
        if (args[0] === 'api' && args[1] === '-X' && args[2] === 'POST') {
          posts.push(args);
          return '';
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
      },
      listBaseMigrations: () => [m('20270609230000')],
      listAddedMigrations: () => [m('20270609230000', 'ludy_stale')],
    });

    expect(result.failed).toBe(false);
    expect(result.skipped).toEqual(['- PR #13081: head ref unavailable; skipped.']);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('repos/DOS/Ludy/actions/runs/9003/rerun');
  });
});
