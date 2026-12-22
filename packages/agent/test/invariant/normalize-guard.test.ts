// SPDX-License-Identifier: AGPL-3.0-only
// A structural guard (#11768): every Unicode normalisation in the injection guards and the meeting checks (`packages/agent/src/injection-guards.ts`, every `member-vy/*.ts`, and whatever they import) goes through
// `safeNormalize` (`mark-run-cap.ts`, #11717). A raw `.normalize(` on text the checks did not write is quadratic in a long run of combining marks (200,000 alternating marks take 25 s), and one came back through a review
// (#11739) and through a merge (#11729). The test walks the static import closure and fails on any use of `normalize` as a member (a call, `.call(`, `.apply(`, an alias `const n = s.normalize`, `['normalize']`, any
// 'normalize' string literal such as `Reflect.get(s, 'normalize')`, a destructuring `{ normalize } = String.prototype`) anywhere in it, except the literal allow-list below, whose files are pinned to an exact count.
// Comments are NOT stripped: stripping needs a parser (a string or a regular expression that holds "/*" would hide code), so a hit in a comment fails too and the comment is reworded.
// The walk FAILS, it never skips: a relative import that does not resolve to an existing `.ts` file under `src/`, a template-literal or computed `import(...)`/`require(...)`, and any bare package outside the literal
// allow-list (`zod`, the node built-ins, and the pinned names of `@ludy/l10n-vn` in `translation-amounts.ts`), because a package is not walked and may normalise raw itself (`@ludy/l10n-vn` does in `banks.ts`).
// Declared leftovers, NOT detected (a text scan, not a parser): a computed or concatenated key (`s['norm' + 'alize']`, `s[key]`), aliasing of `String.prototype` itself followed by a computed read, and
// `Object.getOwnPropertyDescriptor(String.prototype, name)` with a built name; a literal 'normalize' in it is caught. The timing of the guards themselves is `../mark-run-cap.test.ts`. This file is in `test/invariant/`
// (the base branch's copy runs against a PR's code), so a PR cannot relax the allow-list and the check together; it stays self-contained.
import { readFileSync, readdirSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

// The only files of the closure that may use `normalize` as a member themselves, each pinned to the number of hits it has today (comments included) and with its reason. A file is added here only when the call is chained after
// `MARK_RUN_CUT_RE` or sits in `safeNormalize` itself; a second hit in one of these files fails, so the pin is raised only with the reason.
const ALLOWED: ReadonlyMap<string, { readonly count: number; readonly reason: string }> = new Map([
  ['mark-run-cap.ts', { count: 5, reason: '`safeNormalize` itself, the one place that normalises, after cutting each run of marks to the cap: its call, and the comments that name the method' }],
  ['member-vy/meeting-followup-note.ts', { count: 1, reason: 'the chain `.replace(MARK_RUN_CUT_RE, ...)` runs before its `.normalize(\'NFKC\')`' }],
  ['member-vy/meeting-pay-promise.ts', { count: 1, reason: 'the chain `.replace(MARK_RUN_CUT_RE, ...)` runs before its `.normalize(\'NFD\')`' }],
  ['member-vy/meeting-sales-insight.ts', { count: 1, reason: 'the chain `.replace(MARK_RUN_CUT_RE, ...)` runs before its `.normalize(\'NFKD\')`' }],
]);

// The only bare packages (not `zod`, not a node built-in) the closure may import: the file, the package and the exact names it takes. A package is not walked, so a new one, a new file or a new name
// (`fold` of `@ludy/l10n-vn`, which calls `.normalize` raw in `banks.ts`) fails until it is read and added here with its reason.
const PACKAGE_IMPORTS: ReadonlyArray<{ readonly file: string; readonly from: string; readonly names: readonly string[]; readonly reason: string }> = [
  { file: 'member-vy/translation-amounts.ts', from: '@ludy/l10n-vn', names: ['Decimal', 'DecimalValue'], reason: 'decimal arithmetic of the amounts of a translation; no text is normalised through these two' },
];

/**
 * The uses of `normalize` as a member in a source text, comments and strings included (fail closed): `x.normalize(`, `x?.normalize(`, `x.normalize.call(`, `x.normalize.apply(`, `const n = x.normalize`, any 'normalize'
 * string literal (`x['normalize']`, `Reflect.get(x, "normalize")`), and a destructuring pattern that names it (`const { normalize } = String.prototype`). Not `safeNormalize(` and not a function of the file's own that happens
 * to be named `normalize` (also when it is spread: `[...normalize(text)]`).
 */
export function rawNormalizeCalls(text: string): number {
  return (text.match(/(?<!\.)\.\s*normalize\b|['"`]normalize['"`]|\{[^{}]*\bnormalize\b[^{}]*\}\s*=(?!=)/gu) ?? []).length;
}

export interface ImportRef {
  readonly from: string;
  readonly names: readonly string[];
}

// The names a clause between `import`/`export` and `from` takes: `{ a, type B as C }` gives a and B, a namespace or `export *` gives '*', a default gives 'default'.
function namesOf(clause: string): string[] {
  if (clause.includes('*')) return ['*'];
  const names: string[] = [];
  const braces = /\{([^}]*)\}/u.exec(clause);
  if (braces !== null) {
    for (const piece of (braces[1] ?? '').split(',')) {
      const name = piece.trim().replace(/^type\s+/u, '').split(/\s+as\s+/u)[0]?.trim() ?? '';
      if (name !== '') names.push(name);
    }
  }
  const before = (braces === null ? clause : clause.slice(0, braces.index)).trim().replace(/^type\b\s*/u, '').replace(/,$/u, '').trim();
  if (before !== '') names.push('default');
  return names;
}

/**
 * The modules a source text imports or re-exports, with the names it takes (static, side-effect and dynamic with a literal), and the dynamic `import(` / `require(` whose argument is not a plain string literal
 * (a template literal, a variable): those are returned as `opaque` and fail the walk. A commented-out import is read too (it can only add a file or a problem).
 */
export function importsOf(text: string): { refs: ImportRef[]; opaque: string[] } {
  const refs: ImportRef[] = [];
  const opaque: string[] = [];
  for (const match of text.matchAll(/\b(?:import|export)\b([^'";]*?)\bfrom\s*['"]([^'"]+)['"]/gu)) refs.push({ from: match[2] as string, names: namesOf(match[1] ?? '') });
  for (const match of text.matchAll(/\bimport\s*['"]([^'"]+)['"]/gu)) refs.push({ from: match[1] as string, names: [] });
  for (const match of text.matchAll(/\b(?:import|require)\s*\(\s*([^)]*)\)/gu)) {
    const literal = /^(['"])([^'"`$]*)\1$/u.exec((match[1] ?? '').trim());
    if (literal === null) opaque.push(match[0].slice(0, 60));
    else refs.push({ from: literal[2] as string, names: ['*'] });
  }
  return { refs, opaque };
}

// A built-in of node, with or without the `node:` prefix.
const isBuiltin = (from: string): boolean => from.startsWith('node:') || builtinModules.includes(from);

/** The files (relative to `src/`) the entries import, the entries included, and every problem of the walk (a failure, never a skip). */
function walk(entries: readonly string[], read: (file: string) => string | null): { files: string[]; problems: string[] } {
  const seen = new Set<string>();
  const problems: string[] = [];
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = read(file);
    if (text === null) {
      problems.push(`${file}: not a readable file`);
      continue;
    }
    const { refs, opaque } = importsOf(text);
    for (const call of opaque) problems.push(`${file}: dynamic import or require that is not a plain string literal: ${call}`);
    for (const { from, names } of refs) {
      if (from.startsWith('.')) {
        const target = relative(SRC, resolve(dirname(join(SRC, file)), from)).replace(/\\/gu, '/');
        if (target.startsWith('..') || !target.endsWith('.ts') || read(target) === null) problems.push(`${file}: relative import ${from} does not resolve to an existing .ts file under src/`);
        else queue.push(target);
      } else if (isBuiltin(from) || from === 'zod') {
        // allowed: the node built-ins and zod take no text of ours through a normalisation of their own
      } else {
        const entry = PACKAGE_IMPORTS.find((candidate) => candidate.file === file && candidate.from === from);
        const extra = entry === undefined ? names : names.filter((name) => !entry.names.includes(name));
        if (entry === undefined) problems.push(`${file}: bare package ${from} is not in the allow-list`);
        else if (extra.length > 0 || names.length === 0) problems.push(`${file}: ${from} takes ${names.join(', ') || 'nothing'}, the allow-list pins ${entry.names.join(', ')}`);
      }
    }
  }
  return { files: [...seen].sort(), problems };
}

const readSrc = (file: string): string | null => {
  try {
    return readFileSync(join(SRC, file), 'utf8');
  } catch {
    return null;
  }
};

const ENTRIES = ['injection-guards.ts', ...readdirSync(join(SRC, 'member-vy')).filter((name) => name.endsWith('.ts')).map((name) => `member-vy/${name}`)];
const WALK = walk(ENTRIES, readSrc);
const CLOSURE = WALK.files;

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
      "const a = Reflect.get(text, 'normalize');",
      "const d = Object.getOwnPropertyDescriptor(String.prototype, 'normalize');",
      "const a = String.prototype.normalize.call(text, 'NFC');",
      "const a = String.prototype.normalize.apply(text, ['NFC']);",
      "const n = text.normalize; const a = n.call(text, 'NFC');",
      "const { normalize } = String.prototype;",
      "const { normalize: fold } = String.prototype;",
      "let n; ({ normalize: n } = String.prototype);",
      "const { a, normalize, b } = String.prototype;",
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
      "const { a, b } = options; const c = { normalize } ;",
    ]) expect(rawNormalizeCalls(code), code).toBe(0);
  });

  it('reads the imports of a module with the names they take, multi-line ones included', () => {
    const refs = (code: string) => importsOf(code).refs;
    expect(refs("import { a, type B as C } from './a.ts';")).toEqual([{ from: './a.ts', names: ['a', 'B'] }]);
    expect(refs("import type { B } from '../b.ts';")).toEqual([{ from: '../b.ts', names: ['B'] }]);
    expect(refs("import * as c from './c.ts';")).toEqual([{ from: './c.ts', names: ['*'] }]);
    expect(refs("import d from './d.ts';")).toEqual([{ from: './d.ts', names: ['default'] }]);
    expect(refs("import d, { e } from './de.ts';")).toEqual([{ from: './de.ts', names: ['e', 'default'] }]);
    expect(refs("export * from './x.ts';")).toEqual([{ from: './x.ts', names: ['*'] }]);
    expect(refs("export * as ns from './x.ts';")).toEqual([{ from: './x.ts', names: ['*'] }]);
    expect(refs("export { f, g as h } from './f.ts';")).toEqual([{ from: './f.ts', names: ['f', 'g'] }]);
    expect(refs("import './e.ts';")).toEqual([{ from: './e.ts', names: [] }]);
    expect(refs("import {\n  a,\n  b,\n} from '@ludy/l10n-vn';")).toEqual([{ from: '@ludy/l10n-vn', names: ['a', 'b'] }]);
    expect(refs("const m = await import('./lazy.ts'); const r = require('./req.ts');")).toEqual([{ from: './lazy.ts', names: ['*'] }, { from: './req.ts', names: ['*'] }]);
    expect(refs("// import { a } from './commented.ts';")).toEqual([{ from: './commented.ts', names: ['a'] }]);
    expect(importsOf("const m = await import(`./lazy-${name}.ts`);").opaque).toHaveLength(1);
    expect(importsOf("const m = await import(path);").opaque).toHaveLength(1);
    expect(importsOf("const m = require(`./x`);").opaque).toHaveLength(1);
    expect(importsOf("const u = import.meta.url; const m = await import('./lazy.ts');").opaque).toEqual([]);
  });

  it('fails the walk, and never skips, on what it cannot follow', () => {
    const files: Record<string, string> = {
      'a.ts': "import { x } from './b.ts';\nimport { y } from './missing.ts';\nimport z from '../outside.ts';\nimport q from './no-extension';",
      'b.ts': "import { Decimal, fold } from '@ludy/l10n-vn';\nimport { fs } from 'node:fs';\nimport { z } from 'zod';\nconst m = await import(`./b-${n}.ts`);",
      'member-vy/translation-amounts.ts': "import { Decimal, type DecimalValue } from '@ludy/l10n-vn';\nimport pkg from 'left-pad';",
    };
    const { files: seen, problems } = walk(['a.ts', 'member-vy/translation-amounts.ts'], (file) => files[file] ?? null);
    expect(seen).toContain('b.ts');
    expect(problems.join('\n')).toMatch(/a\.ts: relative import \.\/missing\.ts does not resolve/u);
    expect(problems.join('\n')).toMatch(/a\.ts: relative import \.\.\/outside\.ts does not resolve/u);
    expect(problems.join('\n')).toMatch(/a\.ts: relative import \.\/no-extension does not resolve/u);
    expect(problems.join('\n')).toMatch(/b\.ts: bare package @ludy\/l10n-vn is not in the allow-list/u);
    expect(problems.join('\n')).toMatch(/b\.ts: dynamic import or require that is not a plain string literal/u);
    expect(problems.join('\n')).toMatch(/translation-amounts\.ts: bare package left-pad is not in the allow-list/u);
    expect(problems.join('\n')).not.toMatch(/translation-amounts\.ts: @ludy\/l10n-vn/u);
    // a new name of an allowed package fails: `fold` of `@ludy/l10n-vn` calls `.normalize` raw
    const named = walk(['member-vy/translation-amounts.ts'], () => "import { Decimal, fold } from '@ludy/l10n-vn';");
    expect(named.problems).toEqual(["member-vy/translation-amounts.ts: @ludy/l10n-vn takes Decimal, fold, the allow-list pins Decimal, DecimalValue"]);
    const star = walk(['member-vy/translation-amounts.ts'], () => "import * as l10n from '@ludy/l10n-vn';");
    expect(star.problems).toHaveLength(1);
  });

  it('walks the whole closure with no problem (a walker that silently found nothing would pass for ever)', () => {
    expect(CLOSURE.length).toBeGreaterThanOrEqual(60);
    expect(CLOSURE).toContain('injection-guards.ts');
    expect(CLOSURE).toContain('mark-run-cap.ts');
    for (const entry of ENTRIES) expect(CLOSURE).toContain(entry);
    expect(WALK.problems).toEqual([]);
  });

  it('keeps the package allow-list literal and live: each file imports exactly the pinned names', () => {
    for (const { file, from, names, reason } of PACKAGE_IMPORTS) {
      expect(CLOSURE, file).toContain(file);
      const taken = importsOf(readSrc(file) ?? '').refs.filter((ref) => ref.from === from).flatMap((ref) => ref.names);
      expect([...taken].sort(), `${file}: ${reason}`).toEqual([...names].sort());
    }
  });

  it('holds no use of normalize as a member outside the allow-list', () => {
    const raw = CLOSURE.filter((file) => !ALLOWED.has(file)).filter((file) => rawNormalizeCalls(readSrc(file) ?? '') > 0);
    // A hit: go through `safeNormalize(text, form)` from `mark-run-cap.ts` (a comment that names the method is reworded).
    expect(raw).toEqual([]);
  });

  it('keeps the allow-list literal, live and pinned: each file is in the closure with exactly its count, and each chained site cuts the runs in the same chain right before `.normalize(`', () => {
    for (const [file, { count, reason }] of ALLOWED) {
      expect(CLOSURE, file).toContain(file);
      const text = readSrc(file) ?? '';
      expect(rawNormalizeCalls(text), `${file}: ${reason}`).toBe(count);
      // the cut is chained right before the call (not only imported): `.replace(MARK_RUN_CUT_RE, '$1')` then `.normalize(`; removing or reordering the step fails here
      if (file !== 'mark-run-cap.ts') expect(text, file).toMatch(/\.replace\(MARK_RUN_CUT_RE, '\$1'\)\s*\.normalize\(/u);
      else {
        // `safeNormalize` itself: the runs are cut FIRST (`capMarkRuns(text)`), then normalised; `capMarkRuns(text.normalize(form))` has the same hit count and would bring the quadratic cost back. That call is also the only
        // one in the code of the file (the other hits are comments).
        expect(text, file).toMatch(/return capMarkRuns\(text\)\s*\.normalize\(form\);/u);
        const code = text.split('\n').filter((line) => !/^\s*(?:\/\/|\/\*|\*)/u.test(line)).join('\n');
        expect(rawNormalizeCalls(code), `${file}: the code of safeNormalize holds one call`).toBe(1);
      }
    }
    expect(ALLOWED.size).toBe(4);
  });
});
