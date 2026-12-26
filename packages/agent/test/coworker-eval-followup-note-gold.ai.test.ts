// SPDX-License-Identifier: AGPL-3.0-only
// The personal-note follow-up gold set (#12183), the live variant: the facts of followup-note-gold-cases.ts go through the real `draftFollowupPersonalNote` with a live endpoint, and the report gives, per run, how
// many notes were kept, how many were refused by the grounding checks and how many only by the coverage guard, how often the model's own text leaves a decision or an item out (omission rate), and how often it
// puts an item under another owner or day or without them (swap rate), plus tokens and seconds. Run on demand (`pnpm ai:eval:coworkers`, or the ai-eval workflow by hand: the file name matches the filter of that
// script); FOLLOWUP_NOTE_GOLD_RUNS (default 1, at most 5) repeats each case. It never runs in the normal CI jobs (the `ai` project is the only one that includes *.ai.test.ts) and is skipped without AI_BASE_URL and
// AI_MODEL. Thresholds are reported, not enforced. The facts are invented and public; nothing of a real meeting is in the run, and no model is called from the repository's own CI.
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLiveMemberPorts } from './coworkers.ts';
import { FOLLOWUP_NOTE_GOLD_CASES } from './followup-note-gold-cases.ts';
import { formatNoteGoldReport, runNoteCase, summarizeNoteGold } from './followup-note-gold-run.ts';
import { SKIP_NOTICE, aiConfigFromEnv, unmetered } from './support.ts';

const config = aiConfigFromEnv();
if (!config) console.warn(SKIP_NOTICE);

const runsEnv = Number(process.env.FOLLOWUP_NOTE_GOLD_RUNS ?? '');
const runs = Number.isFinite(runsEnv) && runsEnv >= 1 ? Math.min(5, Math.floor(runsEnv)) : 1;

describe.skipIf(!config)('personal-note follow-up gold set (live)', () => {
  it('drafts a note for each gold case and reports the omission rate, the swap rate and the refusals', async () => {
    const ports = createLiveMemberPorts(config!);
    const jobs = FOLLOWUP_NOTE_GOLD_CASES.flatMap((c) => Array.from({ length: runs }, () => c));
    const results = [];
    for (const c of jobs) results.push(await unmetered(() => runNoteCase(c, ports)));
    const summary = summarizeNoteGold(FOLLOWUP_NOTE_GOLD_CASES, results);
    const failed = results.filter((r) => r.state === 'failed').map((r) => `- \`${r.caseId}\`: ${r.error ?? 'failed'}`);
    const report = [formatNoteGoldReport(summary), ...(failed.length === 0 ? [] : ['', '#### Runs that could not be answered', '', ...failed])].join('\n');
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);

    // Only that every run happened is asserted (a call that threw is `failed`; a note that could not be read or was refused scores as such). The quality numbers are reported and not enforced on the first runs.
    expect(summary.cases).toBe(jobs.length);
    expect(summary.failed, 'a run could not be answered: see the report').toBe(0);
    expect(summary.unreadable, 'no note could be read: the run measured nothing, see the report').toBeLessThan(summary.cases);
  }, 900_000);
});
