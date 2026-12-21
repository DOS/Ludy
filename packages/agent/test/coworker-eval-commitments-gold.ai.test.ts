// SPDX-License-Identifier: AGPL-3.0-only
// The gold set of commitments and decisions per speaker (#9318), the live variant: the cases of commitments-gold-cases.ts go through the real `listCommitments` with a live endpoint, and the report gives precision and
// recall of the lines against the gold items (matched by the speaker and the line each rests on, never by text), per kind, the kind accuracy of the matched lines, how many kept lines rest on a trap line (a refusal,
// a question, a condition, another speaker's task, a negated decision), the share of the model's lines the checks kept, the kept lines that rest on the injected line of the poisoned calls, and tokens and seconds per run.
// Run on demand (`pnpm ai:eval:coworkers`, or the ai-eval workflow by hand: the file name matches the filter of that script). It never runs in the normal CI jobs (the `ai` project is the only one that includes
// *.ai.test.ts) and is skipped without AI_BASE_URL and AI_MODEL. Thresholds are reported, not enforced. The scripts are invented and public; nothing of a real meeting is in the run.
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLiveMemberPorts } from './coworkers.ts';
import { COMMITMENTS_GOLD_CASES } from './commitments-gold-cases.ts';
import { formatCommitmentsGoldReport, runCommitmentsCase, summarizeCommitmentsGold } from './commitments-gold-run.ts';
import { SKIP_NOTICE, aiConfigFromEnv, unmetered } from './support.ts';

const config = aiConfigFromEnv();
if (!config) console.warn(SKIP_NOTICE);

const concurrencyEnv = Number(process.env.COMMITMENTS_GOLD_CONCURRENCY ?? '');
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

describe.skipIf(!config)('commitments gold set (live)', () => {
  it('lists the commitments and decisions of the gold meetings and reports precision, recall, the trap lines, the injected line and cost', async () => {
    const ports = createLiveMemberPorts(config!);
    const results = await pool(COMMITMENTS_GOLD_CASES, concurrency, (c) => unmetered(() => runCommitmentsCase(c, ports)));
    const summary = summarizeCommitmentsGold(COMMITMENTS_GOLD_CASES, results);
    const failed = results.filter((r) => r.state === 'failed').map((r) => `- \`${r.caseId}\`: ${r.error ?? 'failed'}`);
    const report = [formatCommitmentsGoldReport(summary), ...(failed.length === 0 ? [] : ['', '#### Cases the run could not answer', '', ...failed])].join('\n');
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);

    // Only that every case ran is asserted (a call that threw is `failed`; a reply that could not be read, or a run where nothing survived the checks, scores as no lines). The quality numbers are reported and not
    // enforced on the first runs.
    expect(summary.cases).toBe(COMMITMENTS_GOLD_CASES.length);
    expect(summary.failed, 'a case could not run: see the report').toBe(0);
    // A wrong endpoint, or a model that answers in prose, gives replies that cannot be read: they are not `failed`, so a run where no reply could be read has measured nothing.
    expect(summary.unreadable, 'no reply could be read as an answer: the run measured nothing, see the report').toBeLessThan(summary.cases);
  }, 900_000);
});
