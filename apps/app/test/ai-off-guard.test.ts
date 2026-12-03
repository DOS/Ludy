// SPDX-License-Identifier: AGPL-3.0-only
// One AI-off rule (issue #6170, DESIGN.md 5.6): a screen that says before the click that AI is off or the budget is spent
// does it through `useAiAvailability` or `AiActionButton`, never through its own read of the meter. A new on-demand AI
// trigger that reads the meter itself (a second copy of the rule, with its own words and its own mistakes) fails here.
// A trigger that checks nothing before the click cannot be told from source text: the server still refuses it and the
// screen's own after-click notice stays (the words for AI_BUDGET_EXHAUSTED and AI_STOPPED live next to each run's other
// failures), so this guard covers the pre-click read, which is where the copies came from.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

// What a pre-click check of the AI meter looks like in source: the read of the meter query, and what a screen does with its answer.
const METER_READ = /\borpc\.ai\.meter\./;
const METER_USE = /\.aiOn\b|\bmeter(?:Query)?\.data\b/;
const SHARED = /\buseAiAvailability\b|\bAiActionButton\b/;

// Files that read the meter and are not an on-demand trigger, or are not moved yet. One reason each; a file that stops matching
// must leave this list (the second test).
const ALLOWED: Record<string, string> = {
  'components/ai-meter.tsx': 'the meter pill itself: it shows the figures, it gates nothing',
  'components/global-top-bar.tsx': 'the shell pill and the Vy entry colour, fed by the org layout; not a trigger',
  'lib/vy.ts': 'the drawer status helper: a pure function over the meter, no read',
  'lib/coworker-chat.ts': 'the chat status helper: a pure function over the meter, no read',
  'routes/org-layout.tsx': 'the shell reads the org-wide meter once and passes it to the top bar',
  'routes/overview.tsx': 'the Home overview reads the org-wide meter for its ambient Vy slots',
  'routes/agents.tsx': 'reads the agents report, not the meter',
  // Moved in the next pull requests of #6170 (notes and my-work, then sign); each leaves this list when it moves.
  'components/note-vy-panel.tsx': 'not moved yet (notes, #6170 PR 2)',
  'components/notes-vy-organizer.tsx': 'not moved yet (notes, #6170 PR 2)',
  'components/my-work-vy-planner.tsx': 'not moved yet (my-work, #6170 PR 2)',
  'components/note-task-proposals.tsx': 'not moved yet (notes, #6170 PR 2)',
  'components/project-tasks-from-source-dialog.tsx': 'not moved yet (projects, #6170 PR 2)',
};

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The files, by path under src/, that check the meter on their own: a read or a use of its answer with no shared hook or button. */
function ownMeterChecks(files: Record<string, string>): string[] {
  const found: string[] = [];
  for (const [path, raw] of Object.entries(files)) {
    const source = withoutComments(raw);
    if (path === 'lib/ai-availability.ts') continue;
    if (!METER_READ.test(source) && !METER_USE.test(source)) continue;
    if (SHARED.test(source)) continue;
    found.push(path);
  }
  return found.sort();
}

function readSources(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(entry) || entry.startsWith('i18n/')) continue;
    files[entry.split('\\').join('/')] = readFileSync(`${SRC}${entry}`, 'utf8');
  }
  return files;
}

describe('the one AI-off rule', () => {
  it('no screen checks the AI meter on its own, outside the listed files', () => {
    const unguarded = ownMeterChecks(readSources()).filter((path) => !(path in ALLOWED));
    expect(
      unguarded,
      `${unguarded.join(', ')} check the AI meter themselves. Use useAiAvailability (and AiActionButton for the trigger) from components/ai-action-button.tsx and lib/ai-availability.ts; DESIGN.md 5.6.`,
    ).toEqual([]);
  });

  it('every listed file still needs its place on the list', () => {
    const files = readSources();
    const own = new Set(ownMeterChecks(files));
    const stale = Object.keys(ALLOWED).filter((path) => !(path in files) || !own.has(path));
    expect(stale, `${stale.join(', ')} no longer check the meter on their own: remove them from ALLOWED.`).toEqual([]);
  });

  it('fails on a new trigger that reads the meter itself, and passes one that uses the shared hook or button', () => {
    const own = `const meter = useQuery({ ...orpc.ai.meter.queryOptions({ input: { module: 'x' } }) });\nconst off = meter.data?.aiOn === false;`;
    expect(ownMeterChecks({ 'components/new-trigger.tsx': own })).toEqual(['components/new-trigger.tsx']);
    expect(ownMeterChecks({ 'components/new-trigger.tsx': `const ai = useAiAvailability('x');` })).toEqual([]);
    expect(ownMeterChecks({ 'components/new-trigger.tsx': `<AiActionButton aiModule="x">Go</AiActionButton>` })).toEqual([]);
    // A comment that names the meter is not a read.
    expect(ownMeterChecks({ 'components/note.tsx': `// gated on orpc.ai.meter.queryOptions and meter.data.aiOn\nconst x = 1;` })).toEqual([]);
  });
});
