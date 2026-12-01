// SPDX-License-Identifier: AGPL-3.0-only
// Cap Vitest worker fan-out on CI (#4072): GitHub's 4-vCPU runners default to 3 worker threads, which oversubscribes
// the VM alongside Vite transforms, MinIO, and child-process-spawning unit suites (deploy.sh, cutover-ludy.sh,
// crove-extract). Leaving 2 vCPUs of headroom stops intermittent 5 s CPU-starvation timeouts without raising testTimeout.
import { availableParallelism } from 'node:os';

export const CI_UNIT_MAX_WORKERS = 2;

/**
 * Resolve the Vitest `maxWorkers` cap when running in CI.
 * @param {Record<string, string | undefined>} [env]
 * @param {number} [availableCpus]
 * @returns {number | undefined}
 */
export function resolveCiMaxWorkers(env = process.env, availableCpus = availableParallelism()) {
  const isCi = env['CI'] === 'true' || env['CI'] === '1';
  if (!isCi) return undefined;
  const cpus = Number.isFinite(availableCpus) && availableCpus > 0 ? Math.floor(availableCpus) : 1;
  return Math.min(CI_UNIT_MAX_WORKERS, Math.max(1, cpus - 1));
}
