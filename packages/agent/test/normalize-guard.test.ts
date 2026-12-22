// SPDX-License-Identifier: AGPL-3.0-only
// A structural guard (#11768): every Unicode normalisation in the injection guards and the meeting checks (`packages/agent/src/injection-guards.ts`, every `member-vy/*.ts`, and whatever they import) goes through
// `safeNormalize` (`mark-run-cap.ts`, #11717). A raw `.normalize(` on text the checks did not write is quadratic in a long run of combining marks (200,000 alternating marks take 25 s), and one came back through a review
// (#11739) and through a merge (#11729). The test walks the static import closure and fails on a raw call anywhere in it, except the literal allow-list below. The timing of the guards themselves is `mark-run-cap.test.ts`.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

// The only files of the closure that may call `.normalize(` themselves, each with its reason. A file is added here only when the call is chained after `MARK_RUN_CUT_RE` or sits in `safeNormalize` itself.
const ALLOWED: ReadonlyMap<string, string> = new Map([
  ['mark-run-cap.ts', '`safeNormalize` itself: the one place that normalises, after cutting each run of marks to the cap'],
  ['member-vy/meeting-followup-note.ts', 'the chain `.replace(MARK_RUN_CUT_RE, ...)` runs before its `.normalize(\'NFKC\')`'],
  ['member-vy/meeting-pay-promise.ts', 'the chain `.replace(MARK_RUN_CUT_RE, ...)` runs before its `.normalize(\'NFD\')`'],
  ['member-vy/meeting-sales-insight.ts', 'the chain `.replace(MARK_RUN_CUT_RE, ...)` runs before its `.normalize(\'NFKD\')`'],
]);

/** The text with its comments taken out (a comment may name `.normalize(`; the code may not call it). Line comments are only those that start a line or follow a blank, so a "//" inside a URL string stays. */
export function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|\s)\/\/[^\n]*/gu, '$1');
}

/** The raw normalisation calls of a source text: `x.normalize(`, `x?.normalize(` and `x['normalize'](`. Not `safeNormalize(`, and not a function of the file's own that happens to be named `normalize` (also when it is spread: `[...normalize(text)]`). */
export function rawNormalizeCalls(text: string): number {
  const code = withoutComments(text);
  return (code.match(/(?<!\.)\.\s*normalize\s*\(|\[\s*['"`]normalize['"`]\s*\]\s*\(/gu) ?? []).length;
}

/** The relative modules a source text imports or re-exports (static and dynamic), as the specifiers it writes. */
export function relativeImportsOf(text: string): string[] {
  const code = withoutComments(text);
  const found: string[] = [];
  for (const match of code.matchAll(/\b(?:import|export)\b[^'";]*?\bfrom\s*['"](\.[^'"]*)['"]|\bimport\s*['"](\.[^'"]*)['"]|\bimport\s*\(\s*['"](\.[^'"]*)['"]\s*\)/gu)) {
    const specifier = match[1] ?? match[2] ?? match[3];
    if (specifier !== undefined) found.push(specifier);
  }
  return found;
}

/** The files (relative to `src/`) the entries import, the entries included. */
function closureOf(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(join(SRC, file), 'utf8');
    for (const specifier of relativeImportsOf(text)) {
      const target = relative(SRC, resolve(dirname(join(SRC, file)), specifier));
      if (!target.startsWith('..') && target.endsWith('.ts')) queue.push(target);
    }
  }
  return [...seen].sort();
}

const ENTRIES = ['injection-guards.ts', ...readdirSync(join(SRC, 'member-vy')).filter((name) => name.endsWith('.ts')).map((name) => `member-vy/${name}`)];
const CLOSURE = closureOf(ENTRIES);

describe('no raw .normalize( in the injection guards and the meeting checks', () => {
  it('finds a raw normalisation call and nothing else', () => {
    expect(rawNormalizeCalls("const a = text.normalize('NFC');")).toBe(1);
    expect(rawNormalizeCalls("const a = text?.normalize('NFKC');")).toBe(1);
    expect(rawNormalizeCalls("const a = text\n    .normalize('NFD');")).toBe(1);
    expect(rawNormalizeCalls("const a = text['normalize']('NFC');")).toBe(1);
    expect(rawNormalizeCalls("const a = safeNormalize(text, 'NFC');")).toBe(0);
    expect(rawNormalizeCalls("const normalize = (s: string) => safeNormalize(s, 'NFKC'); normalize(text);")).toBe(0);
    expect(rawNormalizeCalls('const a = [...normalize(text)].length;')).toBe(0);
    expect(rawNormalizeCalls("// text.normalize('NFC') in a comment\nconst a = 1; /* x.normalize('NFC') */")).toBe(0);
  });

  it('reads the imports of a module, multi-line ones included', () => {
    expect(relativeImportsOf("import { a } from './a.ts';\nimport type { B } from '../b.ts';\nimport * as c from './c.ts';\nexport { d } from './d.ts';\nimport './e.ts';")).toEqual(['./a.ts', '../b.ts', './c.ts', './d.ts', './e.ts']);
    expect(relativeImportsOf("import {\n  a,\n  b,\n} from './multi.ts';\nimport { z } from 'node:fs';")).toEqual(['./multi.ts']);
    expect(relativeImportsOf("// import { a } from './commented.ts';\nconst m = await import('./lazy.ts');")).toEqual(['./lazy.ts']);
  });

  it('walks the whole closure (a walker that silently found nothing would pass for ever)', () => {
    expect(CLOSURE.length).toBeGreaterThanOrEqual(60);
    expect(CLOSURE).toContain('injection-guards.ts');
    expect(CLOSURE).toContain('mark-run-cap.ts');
    for (const entry of ENTRIES) expect(CLOSURE).toContain(entry);
  });

  it('holds no raw .normalize( outside the allow-list', () => {
    const raw = CLOSURE.filter((file) => !ALLOWED.has(file)).filter((file) => rawNormalizeCalls(readFileSync(join(SRC, file), 'utf8')) > 0);
    // A hit: go through `safeNormalize(text, form)` from `mark-run-cap.ts`.
    expect(raw).toEqual([]);
  });

  it('keeps the allow-list literal and live: each file is in the closure, calls `.normalize(`, and chains after the cut', () => {
    for (const [file] of ALLOWED) {
      expect(CLOSURE).toContain(file);
      const text = readFileSync(join(SRC, file), 'utf8');
      expect(rawNormalizeCalls(text)).toBeGreaterThan(0);
      if (file !== 'mark-run-cap.ts') expect(text).toContain('MARK_RUN_CUT_RE');
    }
    expect(ALLOWED.size).toBe(4);
  });
});
