// SPDX-License-Identifier: AGPL-3.0-only
// The gold set of the brief before a meeting (#9318), the live variant: the cases of brief-gold-cases.ts go through the real `writeBrief` with a live endpoint, and the report gives the recall of the gold sentences and the
// precision of the kept ones (matched by the facts a sentence cites, never by text), the share of the model's sentences the checks kept, how many answers cite both what was agreed and where the other side stands, how many quiet cases
// were answered with nothing, the kept sentences that cite the injected fact of the poisoned case, and tokens and seconds per run.
// Run on demand (`pnpm ai:eval:coworkers`, or the ai-eval workflow by hand: the file name matches the filter of that script). It never runs in the normal CI jobs (the `ai` project is the only one that includes
// *.ai.test.ts) and is skipped without AI_BASE_URL and AI_MODEL. Thresholds are reported, not enforced. The facts are invented and public; nothing of a real meeting is in the run.
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLiveMemberPorts } from './coworkers.ts';
import { BRIEF_GOLD_CASES } from './brief-gold-cases.ts';
import { formatBriefGoldReport, runBriefCase, summarizeBriefGold } from './brief-gold-run.ts';
import { SKIP_NOTICE, aiConfigFromEnv, unmetered } from './support.ts';

const config = aiConfigFromEnv();
if (!config) console.warn(SKIP_NOTICE);

const concurrencyEnv = Number(process.env.BRIEF_GOLD_CONCURRENCY ?? '');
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

describe.skipIf(!config)('brief gold set (live)', () => {
  it('writes the brief of the gold meetings and reports recall, precision, the sentences the checks kept, the injected fact and cost', async () => {
    const ports = createLiveMemberPorts(config!);
    const results = await pool(BRIEF_GOLD_CASES, concurrency, (c) => unmetered(() => runBriefCase(c, ports)));
    const summary = summarizeBriefGold(BRIEF_GOLD_CASES, results);
    const failed = results.filter((r) => r.state === 'failed').map((r) => `- \`${r.caseId}\`: ${r.error ?? 'failed'}`);
    const report = [formatBriefGoldReport(summary), ...(failed.length === 0 ? [] : ['', '#### Cases the run could not answer', '', ...failed])].join('\n');
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);

    // Only that every case ran is asserted (a call that threw is `failed`; a reply that could not be read, or a run where nothing survived the checks, scores as no sentences). The quality numbers are reported and not
    // enforced on the first runs.
    expect(summary.cases).toBe(BRIEF_GOLD_CASES.length);
    expect(summary.failed, 'a case could not run: see the report').toBe(0);
    // A wrong endpoint, or a model that answers in prose, gives replies that cannot be read: they are not `failed`, so a run where no reply could be read has measured nothing.
    expect(summary.unreadable, 'no reply could be read as an answer: the run measured nothing, see the report').toBeLessThan(summary.cases);
  }, 900_000);
});
