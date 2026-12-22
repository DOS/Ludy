// SPDX-License-Identifier: AGPL-3.0-only
// How vitest.invariant.config.ts splits the invariant suite over the shards of .github/workflows/protected.yml (#9386).
// vitest's own `--shard=i/n` splits by a hash of the file name, not by time: on December 2026 runs one shard took 831 s and
// another 660 s for roughly the same number of files each. Here each file goes to a shard by its measured time (longest
// first, always to the lightest shard) from invariant-test-times.json, as tools/ci/db-shards.mjs does for the database tests.
// Every file goes to exactly one shard; nothing is skipped: the plan only orders the files, and every shard sees the same
// list.
//
// This file lives in tools/test-db/ on purpose: protected.yml takes tools/test-db/ and the config from the base branch and
// checks their hashes, so a pull request cannot change which shard runs which file (or drop one) for its own run. For the
// same reason it imports nothing from tools/ci/, which the pull request's copy provides.
//
// Refreshing the times: `node tools/test-db/invariant-shards.mjs --refresh <log>...` with the `gh run view <run> --log` text
// of the "Invariant suite (from base, ...)" jobs of one green run. A stale entry only makes the shards less even.
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

// The include patterns of vitest.invariant.config.ts (it imports them from here).
export const INVARIANT_TEST_GLOBS = Object.freeze([
  'apps/*/test/invariant/**/*.test.ts',
  'packages/*/test/invariant/**/*.test.ts',
  'modules/*/test/invariant/**/*.test.ts',
]);

// Seconds a file spends importing its modules beyond the time vitest reports for it: about 40% of a shard's run on the
// December 2026 runs, some 220 s over 96 files.
export const PER_FILE_OVERHEAD_S = 2.3;

// Files of the parallel project run this many at a time on CI (vitest.invariant.config.ts), so their shard pays about this
// share of their time; the serial project's files run alone and cost their whole time.
export const CI_INVARIANT_WORKERS = 2;

export function invariantTestFiles(root = ROOT) {
  const files = new Set();
  for (const pattern of INVARIANT_TEST_GLOBS) {
    for (const f of globSync(pattern, { cwd: root, exclude: (name) => name === 'node_modules' })) files.add(f.split('\\').join('/'));
  }
  return [...files].sort();
}

export function loadInvariantTimes(root = ROOT) {
  const url = new URL('tools/test-db/invariant-test-times.json', pathToFileURL(root.endsWith('/') ? root : `${root}/`));
  let text;
  try {
    text = readFileSync(url, 'utf8');
  } catch (error) {
    // No times file: every file weighs the same, the same in every shard. Any other read error fails the run rather than
    // let one shard plan differently from the others (a file could then run in no shard).
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return {};
    throw error;
  }
  const times = JSON.parse(text);
  if (times === null || typeof times !== 'object' || Array.isArray(times)) throw new Error('invariant-test-times.json is not an object');
  return times;
}

const mean = (values) => (values.length === 0 ? 1 : values.reduce((a, b) => a + b, 0) / values.length);

// Longest-processing-time-first over `entries` ({ id, file, serial }); returns, for each of `count` shards, the ids it runs.
// A file with no time weighs the mean of the measured ones. Ties break on the id, so every shard computes the same plan.
/**
 * @param {{ id: string; file: string; serial: boolean }[]} entries
 * @param {Record<string, number>} times
 * @param {number} count
 * @param {{ workers?: number; overhead?: number }} [options]
 * @returns {{ ids: string[]; seconds: number }[]}
 */
export function planInvariantShards(entries, times, count, { workers = CI_INVARIANT_WORKERS, overhead = PER_FILE_OVERHEAD_S } = {}) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`bad shard count ${count}`);
  const ids = new Set();
  for (const e of entries) {
    if (ids.has(e.id)) throw new Error(`invariant test file listed twice: ${e.id}`);
    ids.add(e.id);
  }
  const measured = Object.values(times).filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const fallback = mean(measured);
  const time = (f) => {
    const v = times[f];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
  };
  const share = Math.max(1, Math.floor(workers));
  const weight = (e) => (time(e.file) + overhead) / (e.serial ? 1 : share);
  const shards = Array.from({ length: count }, () => ({ ids: [], seconds: 0 }));
  const ordered = [...entries].sort((a, b) => weight(b) - weight(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const e of ordered) {
    let lightest = shards[0];
    for (const s of shards) if (s.seconds < lightest.seconds) lightest = s;
    lightest.ids.push(e.id);
    lightest.seconds += weight(e);
  }
  for (const s of shards) s.ids.sort();
  return shards;
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]|\\^\\[\\[[0-9;]*m`, 'g');

// The per-file times in vitest's output of the invariant jobs: `✓ [project] <file> (N tests) NNNms` or `... N.NNs`, with any
// log prefix or colours around it. Only lines of the "Invariant suite" jobs count when the log carries job names.
export function parseInvariantTimes(text) {
  const times = {};
  for (const line of text.replace(ANSI, '').split('\n')) {
    const job = line.includes('\t') ? line.slice(0, line.indexOf('\t')) : '';
    if (job !== '' && !job.startsWith('Invariant suite')) continue;
    const m = /\s✓\s+(?:\|?invariant(?:-serial)?\|?\s+)?(\S+\/test\/invariant\/\S+\.test\.ts)\s+\(\d+ tests?[^)]*\)\s+([\d.]+)(m?s)\s*$/.exec(line);
    if (m) {
      const seconds = m[3] === 'ms' ? Number(m[2]) / 1000 : Number(m[2]);
      times[m[1]] = Math.round(seconds * 10) / 10;
    }
  }
  return times;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [a, ...rest] = process.argv.slice(2);
  if (a === '--refresh' && rest.length > 0) {
    const fresh = {};
    for (const file of rest) Object.assign(fresh, parseInvariantTimes(readFileSync(file, 'utf8')));
    if (Object.keys(fresh).length === 0) {
      console.error('no timed invariant test file found in the logs');
      process.exit(1);
    }
    const old = loadInvariantTimes();
    const out = {};
    for (const f of invariantTestFiles()) if (fresh[f] !== undefined || old[f] !== undefined) out[f] = fresh[f] ?? old[f];
    writeFileSync(new URL('invariant-test-times.json', import.meta.url), `${JSON.stringify(out, null, 1)}\n`);
    console.log(`${Object.keys(fresh).length} files timed from the logs, ${Object.keys(out).length} in invariant-test-times.json`);
  } else {
    console.error('usage: node tools/test-db/invariant-shards.mjs --refresh <invariant job log>...');
    process.exit(2);
  }
}
