// SPDX-License-Identifier: AGPL-3.0-only
// A structural guard (#11768): every Unicode normalisation in the injection guards and the meeting checks (`packages/agent/src/injection-guards.ts`, every `member-vy/*.ts`, and whatever they import) goes through
// `safeNormalize` (`mark-run-cap.ts`, #11717). A raw `.normalize(` on text the checks did not write is quadratic in a long run of combining marks (200,000 alternating marks take 25 s), and one came back through a review
// (#11739) and through a merge (#11729). The test walks the static import closure and fails on any use of `normalize` as a member (a call, `.call(`, `.apply(`, an alias `const n = s.normalize`, `['normalize']`) anywhere in
// it, except the literal allow-list below, whose files are pinned to an exact count. Comments are NOT stripped: stripping needs a parser (a string or a regular expression that holds "/*" would hide code), so a hit in a
// comment fails too and the comment is reworded. The timing of the guards themselves is `../mark-run-cap.test.ts`. This file is in `test/invariant/` (the base branch's copy runs against a PR's code), so a PR cannot relax the allow-list and the check together; it stays self-contained.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

// The only files of the closure that may use `normalize` as a member themselves, each pinned to the number of hits it has today (comments included) and with its reason. A file is added here only when the call is chained after
// `MARK_RUN_CUT_RE` or sits in `safeNormalize` itself; a second hit in one of these files fails, so the pin is raised only with the reason.
const ALLOWED: ReadonlyMap<string, { readonly count: number; readonly reason: string }> = new Map([
  ['mark-run-cap.ts', { count: 4, reason: '`safeNormalize` itself, the one place that normalises, after cutting each run of marks to the cap: its call, and three comments that name `String.prototype.normalize`, `.normalize(` and `text.normalize(form)`' }],
  ['member-vy/meeting-followup-note.ts', { count: 1, reason: 'the chain `.replace(MARK_RUN_CUT_RE, ...)` runs before its `.normalize(\'NFKC\')`' }],
  ['member-vy/meeting-pay-promise.ts', { count: 1, reason: 'the chain `.replace(MARK_RUN_CUT_RE, ...)` runs before its `.normalize(\'NFD\')`' }],
  ['member-vy/meeting-sales-insight.ts', { count: 1, reason: 'the chain `.replace(MARK_RUN_CUT_RE, ...)` runs before its `.normalize(\'NFKD\')`' }],
]);

/**
 * The uses of `normalize` as a member in a source text, comments and strings included (fail closed): `x.normalize(`, `x?.normalize(`, `x.normalize.call(`, `x.normalize.apply(`, `const n = x.normalize`, and `x['normalize']`
 * with or without a call. Not `safeNormalize(` and not a function of the file's own that happens to be named `normalize` (also when it is spread: `[...normalize(text)]`).
 */
export function rawNormalizeCalls(text: string): number {
  return (text.match(/(?<!\.)\.\s*normalize\b|\[\s*['"`]normalize['"`]\s*\]/gu) ?? []).length;
}

/** The relative modules a source text imports or re-exports (static and dynamic), as the specifiers it writes; a commented-out import is read too (it can only add a file to the closure). */
export function relativeImportsOf(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\b(?:import|export)\b[^'";]*?\bfrom\s*['"](\.[^'"]*)['"]|\bimport\s*['"](\.[^'"]*)['"]|\bimport\s*\(\s*['"](\.[^'"]*)['"]\s*\)/gu)) {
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
      const target = relative(SRC, resolve(dirname(join(SRC, file)), specifier)).replace(/\\/gu, '/');
      if (!target.startsWith('..') && target.endsWith('.ts') && existsSync(join(SRC, target))) queue.push(target);
    }
  }
  return [...seen].sort();
}

const ENTRIES = ['injection-guards.ts', ...readdirSync(join(SRC, 'member-vy')).filter((name) => name.endsWith('.ts')).map((name) => `member-vy/${name}`)];
const CLOSURE = closureOf(ENTRIES);

describe('no raw .normalize( in the injection guards and the meeting checks', () => {
  it('finds every use of normalize as a member, and nothing else', () => {
    for (const code of [
      "const a = text.normalize('NFC');",
      "const a = text?.normalize('NFKC');",
      "const a = text\n    .normalize('NFD');",
      "const a = text['normalize']('NFC');",
      'const a = text["normalize"]("NFC");',
      "const a = text[`normalize`]('NFC');",
      "const a = text['normalize'];",
      "const a = String.prototype.normalize.call(text, 'NFC');",
      "const a = String.prototype.normalize.apply(text, ['NFC']);",
      "const n = text.normalize; const a = n.call(text, 'NFC');",
      "const { normalize } = String.prototype; const a = String.prototype.normalize;",
      "const a = text.normalize.bind(text)('NFC');",
      // a comment is counted too, and a string or a regular expression that holds "/*" hides nothing
      "// text.normalize('NFC') in a comment\nconst a = 1;",
      "const open = '/*'; const a = text.normalize('NFC'); const close = '*/';",
      'const open = /\\/*/u; const a = text.normalize("NFC"); const close = "*/";',
    ]) expect(rawNormalizeCalls(code), code).toBeGreaterThan(0);
    expect(rawNormalizeCalls("const a = text.normalize('NFC'); const b = other.normalize('NFD');")).toBe(2);
    for (const code of [
      "const a = safeNormalize(text, 'NFC');",
      "const normalize = (s: string) => safeNormalize(s, 'NFKC'); normalize(text);",
      'const a = [...normalize(text)].length;',
      "const a = text.normalized; const b = text.normalizeForm;",
    ]) expect(rawNormalizeCalls(code), code).toBe(0);
  });

  it('reads the imports of a module, multi-line ones included', () => {
    expect(relativeImportsOf("import { a } from './a.ts';\nimport type { B } from '../b.ts';\nimport * as c from './c.ts';\nexport { d } from './d.ts';\nimport './e.ts';")).toEqual(['./a.ts', '../b.ts', './c.ts', './d.ts', './e.ts']);
    expect(relativeImportsOf("import {\n  a,\n  b,\n} from './multi.ts';\nimport { z } from 'node:fs';")).toEqual(['./multi.ts']);
    expect(relativeImportsOf("// import { a } from './commented.ts';\nconst m = await import('./lazy.ts');")).toEqual(['./commented.ts', './lazy.ts']);
  });

  it('walks the whole closure (a walker that silently found nothing would pass for ever)', () => {
    expect(CLOSURE.length).toBeGreaterThanOrEqual(60);
    expect(CLOSURE).toContain('injection-guards.ts');
    expect(CLOSURE).toContain('mark-run-cap.ts');
    for (const entry of ENTRIES) expect(CLOSURE).toContain(entry);
  });

  it('holds no use of normalize as a member outside the allow-list', () => {
    const raw = CLOSURE.filter((file) => !ALLOWED.has(file)).filter((file) => rawNormalizeCalls(readFileSync(join(SRC, file), 'utf8')) > 0);
    // A hit: go through `safeNormalize(text, form)` from `mark-run-cap.ts` (a comment that names the method is reworded).
    expect(raw).toEqual([]);
  });

  it('keeps the allow-list literal, live and pinned: each file is in the closure with exactly its count, and each chained site cuts the runs in the same chain right before `.normalize(`', () => {
    for (const [file, { count, reason }] of ALLOWED) {
      expect(CLOSURE, file).toContain(file);
      const text = readFileSync(join(SRC, file), 'utf8');
      expect(rawNormalizeCalls(text), `${file}: ${reason}`).toBe(count);
      // the cut is chained right before the call (not only imported): `.replace(MARK_RUN_CUT_RE, '$1')` then `.normalize(`; removing or reordering the step fails here
      if (file !== 'mark-run-cap.ts') expect(text, file).toMatch(/\.replace\(MARK_RUN_CUT_RE, '\$1'\)\s*\.normalize\(/u);
    }
    expect(ALLOWED.size).toBe(4);
  });
});
