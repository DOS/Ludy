// SPDX-License-Identifier: AGPL-3.0-only
// Runs a tsc command and (on Linux / CI) measures its peak Max RSS via `/usr/bin/time -v`,
// failing closed if the process reaches or exceeds `--max-rss-kb=<limit>`.
//
// Usage: node tools/ci/tsc-rss.mjs --max-rss-kb=5242880 -- [tsc args...]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const TIME_BIN = '/usr/bin/time';

/**
 * Parse CLI arguments for `tsc-rss.mjs`.
 * @param {string[]} argv
 * @returns {{ maxRssKb: number, tscArgs: string[] }}
 */
export function parseArgs(argv) {
  const sep = argv.indexOf('--');
  if (sep === -1) {
    throw new Error('Expected `--` separating wrapper options from tsc arguments.');
  }
  const wrapperArgs = argv.slice(0, sep);
  const tscArgs = argv.slice(sep + 1);
  if (tscArgs.length === 0) {
    throw new Error('Expected tsc arguments after `--`.');
  }

  /** @type {number | null} */
  let maxRssKb = null;
  for (const arg of wrapperArgs) {
    if (arg.startsWith('--max-rss-kb=')) {
      const raw = arg.slice('--max-rss-kb='.length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --max-rss-kb value: ${raw}`);
      }
      maxRssKb = parsed;
    } else {
      throw new Error(`Unknown wrapper option: ${arg}`);
    }
  }

  if (maxRssKb === null) {
    throw new Error('Missing required --max-rss-kb=<kb> option.');
  }
  return { maxRssKb, tscArgs };
}

/**
 * Extract Maximum resident set size (kbytes) from `/usr/bin/time -v` output.
 * @param {string} output
 * @returns {number | null}
 */
export function parseMaxRssKb(output) {
  const match = /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(output);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Derive a short readable label for a tsc invocation (package + tsconfig target).
 * @param {string[]} tscArgs
 * @param {string} [cwd]
 * @returns {string}
 */
export function formatLabel(tscArgs, cwd = process.cwd()) {
  const pkg = basename(cwd) || cwd;
  for (let i = 0; i < tscArgs.length; i++) {
    const arg = tscArgs[i];
    if ((arg === '-p' || arg === '--project' || arg === '-b' || arg === '--build') && tscArgs[i + 1]) {
      return `${pkg} ${tscArgs[i + 1]}`;
    }
  }
  return `${pkg} ${tscArgs.join(' ')}`;
}

/**
 * Check whether measured Max RSS stays strictly below the limit.
 * @param {{ label: string, maxRssKb: number | null, limitKb: number, requireMeasurement: boolean }} input
 * @returns {{ ok: boolean, message: string }}
 */
export function checkMaxRss({ label, maxRssKb, limitKb, requireMeasurement }) {
  if (maxRssKb === null) {
    if (requireMeasurement) {
      return {
        ok: false,
        message: `::error::${label}: failed to measure tsc Max RSS from ${TIME_BIN} -v output.`,
      };
    }
    return {
      ok: true,
      message: `[tsc-rss] ${label}: Max RSS measurement skipped (non-Linux local run).`,
    };
  }
  const gib = (maxRssKb / (1024 * 1024)).toFixed(2);
  const limitGib = (limitKb / (1024 * 1024)).toFixed(2);
  if (maxRssKb >= limitKb) {
    return {
      ok: false,
      message: `::error::${label}: tsc Max RSS ${maxRssKb} KB (${gib} GiB) reached/exceeded limit ${limitKb} KB (${limitGib} GiB).`,
    };
  }
  return {
    ok: true,
    message: `[tsc-rss] ${label}: Max RSS ${maxRssKb} KB (${gib} GiB) < ${limitKb} KB (${limitGib} GiB)`,
  };
}

function resolveTscBin(cwd) {
  for (const candidate of [
    resolve(cwd, 'node_modules/.bin/tsc'),
    resolve(REPO_ROOT, 'node_modules/.bin/tsc'),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return 'tsc';
}

function main() {
  const { maxRssKb: limitKb, tscArgs } = parseArgs(process.argv.slice(2));
  const cwd = process.cwd();
  const label = formatLabel(tscArgs, cwd);
  const isCi = process.env.CI === 'true';
  const tscBin = resolveTscBin(cwd);
  const effectiveArgs =
    isCi && !tscArgs.includes('--extendedDiagnostics')
      ? [...tscArgs, '--extendedDiagnostics']
      : tscArgs;

  const canMeasureWithTime = process.platform === 'linux' && existsSync(TIME_BIN);
  if (isCi && !canMeasureWithTime) {
    console.error(`::error::${label}: ${TIME_BIN} on Linux is required in CI to assert tsc Max RSS < ${limitKb} KB.`);
    process.exit(1);
  }

  console.log(`=== ${label} ===`);

  if (!canMeasureWithTime) {
    const run = spawnSync(tscBin, effectiveArgs, { stdio: 'inherit' });
    if (run.error) {
      console.error(`[tsc-rss] ${label}: ${run.error.message}`);
      process.exit(1);
    }
    process.exit(run.status ?? 1);
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'ludy-tsc-rss-'));
  const timeFile = join(tempDir, 'time.txt');
  const { run, timeOutput } = (() => {
    try {
      const proc = spawnSync(TIME_BIN, ['-v', '-o', timeFile, tscBin, ...effectiveArgs], {
        stdio: 'inherit',
      });
      const output = existsSync(timeFile) ? readFileSync(timeFile, 'utf8') : '';
      return { run: proc, timeOutput: output };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  })();

  const measuredKb = parseMaxRssKb(timeOutput);
  const verdict = checkMaxRss({
    label,
    maxRssKb: measuredKb,
    limitKb,
    requireMeasurement: isCi,
  });

  if (run.error) {
    console.error(`[tsc-rss] ${label}: ${run.error.message}`);
    process.exit(1);
  }

  if (verdict.ok) {
    console.log(verdict.message);
  } else {
    console.error(verdict.message);
  }

  if (run.status !== 0) {
    process.exit(run.status ?? 1);
  }
  if (!verdict.ok) {
    process.exit(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
