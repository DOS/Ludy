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

// Files that read the meter and are not an on-demand trigger: the pills, the shell and the pure status helpers. One reason each;
// a file that stops matching must leave this list (the second test).
const ALLOWED: Record<string, string> = {
  'components/ai-meter.tsx': 'the meter pill itself: it shows the figures, it gates nothing',
  'components/global-top-bar.tsx': 'the shell pill and the Vy entry colour, fed by the org layout; not a trigger',
  'lib/vy.ts': 'the drawer status helper: a pure function over the meter, no read',
  'lib/coworker-chat.ts': 'the chat status helper: a pure function over the meter, no read',
  'routes/org-layout.tsx': 'the shell reads the org-wide meter once and passes it to the top bar',
  'routes/overview.tsx': 'the Home overview reads the org-wide meter for its ambient Vy slots',
  'routes/agents.tsx': 'reads the agents report, not the meter',
  'routes/agent-profile.tsx': 'reads the agent profile query, not the meter (renders AI-off banner and meter pill only; no on-demand AI trigger)',
  'routes/vy-workspace.tsx': 'the Vy workspace reads the org-wide meter for its ambient chat slots',
  'router.tsx': 'prefetches the org-wide meter in vyWorkspaceRoute.loader; not a trigger',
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

// The Sign AI triggers say before the click that AI is off or the budget is spent (#6170): a plain Button on one of them fails
// here. Each is found by the text of its own opening tag; the sign module's budget covers them.
const SIGN_TRIGGERS = [
  ['components/sign/contract-drafter-dialog.tsx', 'data-testid="drafter-vy-prefill-btn"'],
  ['components/sign/contract-drafter-dialog.tsx', 'data-testid="drafter-vy-propose-btn"'],
  ['components/sign/audit-dossier-dialog.tsx', 'data-testid="sign-audit-dossier-vy-btn"'],
  ['components/sign/followup-envelope-dialog.tsx', 'data-testid="followup-vy-draft-btn"'],
  ['components/sign/envelope-obligations-card.tsx', 'data-testid="sign-obligation-extract-btn"'],
  ['components/sign/envelope-playbook-card.tsx', 'data-testid="playbook-run-ai-btn"'],
  ['components/sign/vy-clause-panel.tsx', 'onClick={onAnalyze}'],
  ['components/sign/envelope-kyc-card.tsx', 'data-testid={`sign-kyc-analyze-vy-${slot.fieldId}`}'],
  ['components/sign/contract-vault-bar.tsx', 'data-testid="sign-vault-ask-btn"'],
  ['components/sign/envelope-comments-card.tsx', 'data-testid={`envelope-comment-vy-draft-${root.id}`}'],
  ['components/project-acceptance-sign-handoff.tsx', 'data-testid="project-acceptance-ask-vy"'],
  ['routes/sign-envelope-detail.tsx', 'data-testid="vy-suggest-logic-btn"'],
  ['components/sign/envelope-approval-card.tsx', 'data-testid="sign-approval-vy-brief-btn"'],
  ['components/sign/vy-invite-composer.tsx', 'data-testid={triggerTestId}'],
  ['routes/sign-templates.tsx', 'data-testid="template-quote-vy-prefill-btn"'],
  ['routes/sign-templates.tsx', 'data-testid="template-vy-suggest-fields-btn"'],
  ['routes/sign-templates.tsx', 'data-testid="sign-tpl-intake-check-btn"'],
  ['routes/sign-envelope-detail.tsx', 'data-testid="sign-envelope-intake-check-btn"'],
  ['components/sign/move-to-folder-dialog.tsx', 'data-testid="sign-folder-vy-suggest-btn"'],
  ['routes/sign-envelopes.tsx', 'data-testid="sign-renewal-brief-vy-btn"'],
] as const;

describe('Sign AI triggers', () => {
  const files = readSources();
  for (const [file, marker] of SIGN_TRIGGERS) {
    it(`${marker} in ${file} is an AiActionButton for the sign budget`, () => {
      const source = files[file];
      expect(source, file).toBeDefined();
      const at = source!.indexOf(marker);
      expect(at, marker).toBeGreaterThan(-1);
      const open = source!.lastIndexOf('<AiActionButton', at);
      expect(open, `${marker} must be an AiActionButton`).toBeGreaterThan(source!.lastIndexOf('<Button', at));
      expect(source!.slice(open, at)).toContain('aiModule="sign"');
    });
  }

  it('the version diff dialog turns off its AI part before the click through useAiBlock', () => {
    expect(files['components/sign/version-diff-dialog.tsx']).toContain("useAiBlock('sign')");
  });
});
