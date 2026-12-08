// SPDX-License-Identifier: AGPL-3.0-only
// The model port of the member's Vy (summaryModelPort in src/member-vy-ports.ts) meters each call under the feature its prompt names (#7140). A feature without a case of its own used to fall into the
// `default:` branch and be billed as a meeting summary with no test failing; now the default branch fails the call, and this test keeps every feature, and every caller that reaches the port, out of it:
//   1. every feature of MODEL_FEATURES has its own `case` in the port, except the summary's own (named or not named), and the port has no case for a feature that is not on the list;
//   2. the `default:` branch throws, it bills nothing;
//   3. every call of runFeature in packages/agent/src/member-vy names its feature, except the notes enhance of meeting-summary.ts (the port's own, metered as the summary; the summary names the feature
//      its input carries), and nothing outside run-feature.ts and the binding of the ports calls a model port directly, so no production path reaches the port with a feature that is not on the list;
//   4. the live notes name meetings.live_summary, which is a run feature of the member's Vy as well as a meter key: the meter of a member run only takes run features (kernel.member_vy.meter.*), so a key
//      that is no run feature would be refused for every org that runs live notes, and its module is the module of the run, so the budget line and the kill switches are the ones the call had before.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AI_FEATURES } from '@ludy/agent';
import { MODEL_FEATURES } from '@ludy/agent/member-vy';
import { MEMBER_VY_FEATURES } from '@ludy/kernel';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path);
    return name.endsWith('.ts') ? [path] : [];
  });

// The port's own function, from its declaration to the next top-level declaration.
const portSource = (() => {
  const text = strip(read('apps/kernel/src/member-vy-ports.ts'));
  const start = text.indexOf('export function summaryModelPort(');
  const end = text.indexOf('const nothingToRemember', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
})();
const cases = [...portSource.matchAll(/case '([a-z_.]+)':/g)].map((m) => m[1] as string);
const SUMMARYS_OWN = 'meetings.summary';

describe('the model port bills each feature under its own key (#7140)', () => {
  it('finds the features and the cases it guards (the scan is not vacuous)', () => {
    expect(MODEL_FEATURES.length).toBeGreaterThan(30);
    expect(cases.length).toBeGreaterThan(30);
    expect(MODEL_FEATURES).toContain('meetings.live_summary');
  });

  it('has a case of its own for every feature of the list but the summary, and none for a feature that is not on it', () => {
    const listed: readonly string[] = MODEL_FEATURES;
    expect(
      listed.filter((feature) => feature !== SUMMARYS_OWN && !cases.includes(feature)),
      'a feature without a case would fail the call instead of being billed as a summary',
    ).toEqual([]);
    expect(cases.filter((feature) => !listed.includes(feature)), 'a case for a feature that is not in MODEL_FEATURES').toEqual([]);
    expect(new Set(cases).size, 'a feature with two cases').toBe(cases.length);
  });

  it('does not bill what it does not know: the default branch throws, and only the unnamed feature and the summary take the summary call', () => {
    expect(portSource).toMatch(/default:\s*throw new NoteAiModelError\('failed'\)/);
    expect(portSource).toMatch(/case undefined:\s*case 'meetings\.summary':\s*return generateMeetingSummaryText\(config, prompt, timeoutMs, options\?\.signal\);/);
    expect(portSource).toMatch(/case 'meetings\.live_summary':\s*return generateMeetingSummaryText\(config, prompt, timeoutMs, options\?\.signal, 'meetings\.live_summary'\);/);
  });

  it('is reached only through runFeature, and every call of it names its feature but the notes enhance', () => {
    const dir = join(ROOT, 'packages/agent/src/member-vy');
    const unnamed: string[] = [];
    const named = new Set<string>();
    for (const file of sources(dir)) {
      const name = file.slice(dir.length + 1);
      if (name === 'run-feature.ts') continue;
      const text = strip(readFileSync(file, 'utf8'));
      let from = 0;
      for (;;) {
        const at = text.indexOf('runFeature(', from);
        if (at === -1) break;
        from = at + 'runFeature('.length;
        // The call's first argument: up to its matching parenthesis.
        let depth = 1;
        let end = from;
        while (end < text.length && depth > 0) {
          const ch = text[end];
          if (ch === '(') depth += 1;
          else if (ch === ')') depth -= 1;
          end += 1;
        }
        const call = text.slice(from, end);
        if (/\bfeature\b/.test(call)) for (const m of call.matchAll(/feature(?::\s*|\s*\?\s*|\s*=\s*)['"`]([a-z_.]+)['"`]/g)) named.add(m[1] as string);
        else if (!/^import /m.test(text.slice(Math.max(0, at - 40), at))) unnamed.push(name);
      }
    }
    // Only the notes enhance of meeting-summary.ts names nothing: the port's own, metered as the summary (it is a run of the summary's own feature). The summary names its feature when its input does
    // (the live notes pass meetings.live_summary through summarizeMeeting), so its call carries the word `feature`.
    expect(unnamed, 'a feature module that calls runFeature without naming its feature is billed as a summary').toEqual(['meeting-summary.ts']);
    for (const feature of named) expect(MODEL_FEATURES as readonly string[], `${feature} is named by a caller but is not in MODEL_FEATURES`).toContain(feature);
  });

  it('has no other caller of a model port in the product code', () => {
    const offenders: string[] = [];
    for (const root of ['packages/agent/src', 'apps/kernel/src', 'modules']) {
      for (const file of sources(join(ROOT, root))) {
        const rel = file.slice(ROOT.length);
        if (/\/test\//.test(rel) || rel.endsWith('run-feature.ts') || rel.endsWith('member-vy/ports.ts')) continue;
        if (/\b(?:ports|deps|bound)\.model\.generate\(|\bmodel\.generate\(/.test(strip(readFileSync(file, 'utf8')))) offenders.push(rel);
      }
    }
    expect(offenders, 'a direct call of ModelPort.generate outside runFeature would reach the port with a prompt this test does not read').toEqual([]);
  });

  it('meters the live notes under a key that is a run feature of the member Vy, in the module of the run (no other budget line, kill switch or entitlement than before)', () => {
    const key = 'meetings.live_summary';
    expect(Object.keys(MEMBER_VY_FEATURES)).toContain(key);
    expect(AI_FEATURES[key]).toBe('meetings');
    expect(MEMBER_VY_FEATURES[key].module).toBe(AI_FEATURES[key]);
    // The summary the live notes were billed as: the same module, so the same org, module and agent budget and kill switches apply.
    expect(AI_FEATURES[SUMMARYS_OWN]).toBe(AI_FEATURES[key]);
    expect(MEMBER_VY_FEATURES[SUMMARYS_OWN].module).toBe(MEMBER_VY_FEATURES[key].module);
    // The call site names it, and the meter's key is the same word as the run's.
    expect(strip(read('apps/kernel/src/member-vy-ports.ts'))).toContain("feature: 'meetings.live_summary'");
    // Every key of the member's run meter that the port can name is a run feature too, in the same module as its meter key.
    for (const feature of MODEL_FEATURES) {
      if (!(feature in MEMBER_VY_FEATURES)) continue;
      expect(MEMBER_VY_FEATURES[feature as keyof typeof MEMBER_VY_FEATURES].module, `${feature}: the run's module and the meter's module differ`).toBe(AI_FEATURES[feature as keyof typeof AI_FEATURES]);
    }
  });
});
