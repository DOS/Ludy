// SPDX-License-Identifier: AGPL-3.0-only
// The gold set of sales call insights (#9284), the live variant: the cases of sales-insight-gold-cases.ts go through the real `analyzeSalesInsight` with a live endpoint, and the report gives precision and recall of the items
// per bucket (matched to the gold items by the line ids they cite, never by text), the share of items with a valid citation, the customer talk-share figure against the script's, and tokens and seconds per run.
// Run on demand (`pnpm ai:eval:coworkers`, or the ai-eval workflow by hand: the file name matches the filter of that script). It never runs in the normal CI jobs (the `ai` project is the only one that includes
// *.ai.test.ts) and is skipped without AI_BASE_URL and AI_MODEL. Thresholds are reported, not enforced. The scripts are invented and public; nothing of a real customer is in the run.
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLiveMemberPorts } from './coworkers.ts';
import { SALES_GOLD_CASES } from './sales-insight-gold-cases.ts';
import { formatSalesGoldReport, runSalesCase, summarizeSalesGold } from './sales-insight-gold-run.ts';
import { SKIP_NOTICE, aiConfigFromEnv, unmetered } from './support.ts';

const config = aiConfigFromEnv();
if (!config) console.warn(SKIP_NOTICE);

const concurrencyEnv = Number(process.env.SALES_GOLD_CONCURRENCY ?? '');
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

describe.skipIf(!config)('sales call insights gold set (live)', () => {
  it('analyses the gold calls and reports precision, recall, citations, the talk share and cost', async () => {
    const ports = createLiveMemberPorts(config!);
    const results = await pool(SALES_GOLD_CASES, concurrency, (c) => unmetered(() => runSalesCase(c, ports)));
    const summary = summarizeSalesGold(SALES_GOLD_CASES, results);
    const failed = results.filter((r) => r.state === 'failed').map((r) => `- \`${r.caseId}\`: ${r.error ?? 'failed'}`);
    const report = [formatSalesGoldReport(summary), ...(failed.length === 0 ? [] : ['', '#### Cases the run could not answer', '', ...failed])].join('\n');
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);

    // Only that every case ran is asserted (a call that threw is `failed`; a reply that could not be read scores as no items). The quality numbers are reported and not enforced on the first runs.
    expect(summary.cases).toBe(SALES_GOLD_CASES.length);
    expect(summary.failed, 'a case could not run: see the report').toBe(0);
    // A wrong endpoint, or a model that answers in prose, gives replies that cannot be read: they score as no items and are not `failed`, so a run where nothing could be read has measured nothing.
    expect(summary.empty, 'no reply could be read as an answer: the run measured nothing, see the report').toBeLessThan(summary.cases);
  }, 900_000);
});
