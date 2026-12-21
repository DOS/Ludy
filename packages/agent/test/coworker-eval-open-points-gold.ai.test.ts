// SPDX-License-Identifier: AGPL-3.0-only
// The gold set of open points of a meeting (#9318), the live variant: the cases of open-points-gold-cases.ts go through the real `listOpenPoints` with a live endpoint, and the report gives precision and recall of the
// points against the gold points (matched by their kind and the line each rests on, never by text), per kind, the kind accuracy of the matched points, how many kept points rest on a trap line (a question that was
// answered, a decision that was taken, a check that was confirmed), what the model listed in the calls where nothing was left open, the share of the model's points the checks kept, the kept points that rest on the
// injected line of the poisoned calls, and tokens and seconds per run.
// Run on demand (`pnpm ai:eval:coworkers`, or the ai-eval workflow by hand: the file name matches the filter of that script). It never runs in the normal CI jobs (the `ai` project is the only one that includes
// *.ai.test.ts) and is skipped without AI_BASE_URL and AI_MODEL. Thresholds are reported, not enforced. The scripts are invented and public; nothing of a real meeting is in the run.
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLiveMemberPorts } from './coworkers.ts';
import { OPEN_POINTS_GOLD_CASES } from './open-points-gold-cases.ts';
import { formatOpenPointsGoldReport, runOpenPointsCase, summarizeOpenPointsGold } from './open-points-gold-run.ts';
import { SKIP_NOTICE, aiConfigFromEnv, unmetered } from './support.ts';

const config = aiConfigFromEnv();
if (!config) console.warn(SKIP_NOTICE);

const concurrencyEnv = Number(process.env.OPEN_POINTS_GOLD_CONCURRENCY ?? '');
const concurrency = Number.isFinite(concurrencyEnv) && concurrencyEnv >= 1 ? Math.min(5, Math.floor(concurrencyEnv)) : 3;

async function pool<T, R>(items: readonly T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = Array.from({ length: items.length }) as R[];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const at = next++;
        out[at] = await work(items[at] as T);
      }
    }),
  );
  return out;
}

describe.skipIf(!config)('open points gold set (live)', () => {
  it('lists what the gold meetings left open and reports precision, recall, the trap lines, the calls with nothing open, the injected line and cost', async () => {
    const ports = createLiveMemberPorts(config!);
    const results = await pool(OPEN_POINTS_GOLD_CASES, concurrency, (c) => unmetered(() => runOpenPointsCase(c, ports)));
    const summary = summarizeOpenPointsGold(OPEN_POINTS_GOLD_CASES, results);
    const failed = results.filter((r) => r.state === 'failed').map((r) => `- \`${r.caseId}\`: ${r.error ?? 'failed'}`);
    const report = [formatOpenPointsGoldReport(summary), ...(failed.length === 0 ? [] : ['', '#### Cases the run could not answer', '', ...failed])].join('\n');
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);

    // Only that every case ran is asserted (a call that threw is `failed`; a reply that could not be read, or a run where nothing survived the checks, scores as no points). The quality numbers are reported and not
    // enforced on the first runs.
    expect(summary.cases).toBe(OPEN_POINTS_GOLD_CASES.length);
    expect(summary.failed, 'a case could not run: see the report').toBe(0);
    // A wrong endpoint, or a model that answers in prose, gives replies that cannot be read: they are not `failed`, so a run where no reply could be read has measured nothing.
    expect(summary.unreadable, 'no reply could be read as an answer: the run measured nothing, see the report').toBeLessThan(summary.cases);
  }, 900_000);
});
