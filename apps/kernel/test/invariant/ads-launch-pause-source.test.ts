// SPDX-License-Identifier: AGPL-3.0-only
// The source pins of the stop and the pause (ADR-0043 points 4 and 7a, issue #2296, W2-4a; the database's own pins are in ads-launch-stop.db.test.ts): the pause job is
// given a frozen view of the platform's writer with one call that finds what a launch made by its tag and sets it PAUSED, and nothing else; nothing in the pause path can
// activate, create, archive, verify or revoke; the only caller of that call is the one shared step the pause job and the revoke sweep both make; every command that stops
// a launch writes the event the pause job is fed by; and the queue, its schedule and the definers of the wind-down are named where they should be and nowhere else. They read
// the sources, so a new caller of a status change, a pause path that learns to un-pause, or a stop that forgets the event fails here before it reaches review. Keep this
// directory self-contained.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { collectDynamicModuleLoads, collectModuleImports, exactPkgNamedImports, pkgImportMatches } from './fixtures/ad-platform-imports.ts';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SKIP = new Set(['node_modules', 'dist', 'test', 'tests', '.git', '.turbo', 'coverage']);

// The TypeScript sources of the apps, packages and modules (not their tests), as paths from the repository root.
function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sources(path, out);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(relative(ROOT, path).replaceAll('\\', '/'));
  }
  return out;
}

const ALL = ['apps', 'packages', 'modules', 'tools'].filter((d) => existsSync(join(ROOT, d))).flatMap((d) => sources(join(ROOT, d)));
const READ_CACHE = new Map<string, string>();
const read = (path: string): string => {
  const cached = READ_CACHE.get(path);
  if (cached !== undefined) return cached;
  const content = readFileSync(join(ROOT, path), 'utf8');
  READ_CACHE.set(path, content);
  return content;
};
const AD_PLATFORM_PKG = '@ludy/ad-platform';
const singleAdPlatformImport = (src: string): boolean => {
  if (collectDynamicModuleLoads(src).length > 0) return false;
  const matches = pkgImportMatches(src, AD_PLATFORM_PKG, collectModuleImports(src));
  return matches.length === 1 && matches[0]?.specifier === AD_PLATFORM_PKG;
};
const pauseNamedImports = (src: string): string[] => exactPkgNamedImports(src, AD_PLATFORM_PKG).names;
const naming = (text: string) => ALL.filter((path) => read(path).includes(text)).sort();
// Code only: the lines that are not comments.
const CODE_CACHE = new Map<string, string>();
const code = (path: string): string => {
  const cached = CODE_CACHE.get(path);
  if (cached !== undefined) return cached;
  const stripped = read(path).split('\n').filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*')).join('\n');
  CODE_CACHE.set(path, stripped);
  return stripped;
};
const count = (text: string, part: string) => text.split(part).length - 1;

describe('what the pause job may reach of the platform\'s writer (#2296, W2-4a)', () => {
  it('is given the narrowed pause view: one frozen method, built from two calls of a writer, setting no status but paused', () => {
    const view = code('packages/ad-platform/src/pausers.ts').replace(/^import .*$/gm, '');
    expect(view).toContain('return Object.freeze({ pauseLaunch:');
    const named = new Set([...view.matchAll(/\bwriter\.(\w+)/g)].map((m) => m[1]));
    expect([...named].sort()).toEqual(['findByTag', 'setStatus']);
    // The only status it names is paused, and nothing in it can create, activate, archive, verify, revoke or reach the network.
    expect([...view.matchAll(/'paused'|'archived'|'active'|\bACTIVE\b|\bPAUSED\b|\bARCHIVED\b/g)].map((m) => m[0])).toEqual(["'paused'"]);
    expect(view).not.toMatch(/\b(activate|unpause|resume|archive)\w*\s*\(|revokeToken|verify\(|create\w+\(|\bfetch\b|\bhttps?:\/\//i);
    // The view is built in one place, and the map of a deployment in one other, next to the launch writers.
    expect(naming('pauserOf(')).toEqual(['packages/ad-platform/src/launch-writers.ts', 'packages/ad-platform/src/pausers.ts', 'packages/ad-platform/src/revokers.ts']);
    expect(naming('adPausers(')).toEqual(['apps/kernel/src/kernel.ts', 'packages/ad-platform/src/launch-writers.ts']);
    expect(code('apps/kernel/src/kernel.ts')).toMatch(/adPausers: adPausersOf\(config\)/);
  });

  it('has one caller of the pause outside the package, the shared step, and no caller of a status change anywhere outside the package', () => {
    expect(naming('.pauseLaunch(').filter((p) => !p.startsWith('packages/ad-platform/'))).toEqual(['apps/kernel/src/ads-pause-run.ts']);
    expect(naming('.setStatus(').filter((p) => !p.startsWith('packages/ad-platform/'))).toEqual([]);
    // The two jobs that make the step: the pause job (the live connection's token) and the revoke sweep (the sealed copy), and nothing else.
    expect(naming('pauseWork(')).toEqual(['apps/kernel/src/ads-pause-run.ts', 'apps/kernel/src/ads-pause.ts', 'apps/kernel/src/ads-revoke.ts']);
    // The shared step hands the secret to the narrowed pauser and nothing else: no log, no error text, no command.
    const step = code('apps/kernel/src/ads-pause-run.ts');
    expect(step).not.toMatch(/console\./);
    expect(step).not.toMatch(/runtime\.|\.execute\(|\.query\(/);
    expect(step).not.toMatch(/error\.message|String\(error\)/);
    const rawPauseRun = read('apps/kernel/src/ads-pause-run.ts');
    expect(collectDynamicModuleLoads(rawPauseRun)).toEqual([]);
    expect(singleAdPlatformImport(rawPauseRun)).toBe(true);
    // Comments, non-import string literals, object/class keys, rest params, and TS Function type positions do not trigger false positives.
    const commentOrStringOnly = [
      `// reference to ${AD_PLATFORM_PKG} import(x) require(x) eval('x') new Function('x')`,
      `/* from '${AD_PLATFORM_PKG}' createRequire(import.meta.url) getBuiltinModule */`,
      `const note = "Use ${AD_PLATFORM_PKG}; import(x); require(y); createRequire; eval; Function";`,
      `const tpl = \`import(\${'x'}) require(\${'y'})\`;`,
      `type F = Function;`,
      `export class SafeHelper { constructor() {} }`,
      `export function safeRest(...x: unknown[]) { return x.length; }`,
      `export const meta = { eval: 1, Function: 2, require: 3, constructor: 4 } satisfies Record<string, number>;`,
      `export const fn: F = (x: unknown) => (x as Function);`,
      `import type { AdPauser } from '${AD_PLATFORM_PKG}';`,
    ].join('\n');
    expect(collectDynamicModuleLoads(commentOrStringOnly)).toEqual([]);
    expect(singleAdPlatformImport(commentOrStringOnly)).toBe(true);
    expect(pauseNamedImports(commentOrStringOnly)).toEqual(['AdPauser']);
    // Tripwire: importing a subpath fails the exact-package guard.
    const subpath = `import type { AdPauser } from '${AD_PLATFORM_PKG}/writers';`;
    expect(singleAdPlatformImport(subpath)).toBe(false);
    expect(() => pauseNamedImports(subpath)).toThrow(/Unexpected subpath import/);
    // Tripwire: dynamic/computed import(), require(), createRequire(), getBuiltinModule, eval(), and Function() are banned (#4080).
    const baseImport = `import type { AdPauser } from '${AD_PLATFORM_PKG}';`;
    const dynamicCases: Array<{ label: string; src: string }> = [
      { label: 'computed import(x)', src: `${baseImport}\nconst x = '${AD_PLATFORM_PKG}';\nexport const load = () => import(x);` },
      { label: 'computed import(x) alone', src: `const x = '${AD_PLATFORM_PKG}';\nexport const load = () => import(x);` },
      { label: 'interpolated template import(`...`)', src: `${baseImport}\nconst scope = '@ludy';\nexport const load = () => import(\`\${scope}/ad-platform\`);` },
      { label: 'concatenated import(a + b)', src: `${baseImport}\nexport const load = () => import('@ludy/' + 'ad-platform');` },
      { label: 'static dynamic import()', src: `${baseImport}\nexport const load = () => import('${AD_PLATFORM_PKG}');` },
      { label: 'no-sub template dynamic import(`...`)', src: `${baseImport}\nexport const load = () => import(\`${AD_PLATFORM_PKG}\`);` },
      { label: 'require(x)', src: `${baseImport}\nconst x = '${AD_PLATFORM_PKG}';\nexport const m = require(x);` },
      { label: 'require literal', src: `${baseImport}\nexport const m = require('${AD_PLATFORM_PKG}');` },
      { label: 'require.resolve(x)', src: `${baseImport}\nconst x = '${AD_PLATFORM_PKG}';\nexport const p = require.resolve(x);` },
      { label: 'aliased require', src: `${baseImport}\nconst req = require;\nexport const m = req('${AD_PLATFORM_PKG}');` },
      { label: 'globalThis["require"](x)', src: `${baseImport}\nconst x = '${AD_PLATFORM_PKG}';\nexport const m = globalThis['require'](x);` },
      { label: 'createRequire(import.meta.url)(x)', src: `${baseImport}\nconst x = '${AD_PLATFORM_PKG}';\nexport const m = createRequire(import.meta.url)(x);` },
      { label: 'aliased createRequire from node:module', src: `${baseImport}\nimport { createRequire as cr } from 'node:module';\nconst x = '${AD_PLATFORM_PKG}';\nexport const m = cr(import.meta.url)(x);` },
      { label: 'process.getBuiltinModule', src: `${baseImport}\nexport const m = process.getBuiltinModule('node:module');` },
      { label: 'destructured getBuiltinModule', src: `${baseImport}\nconst { getBuiltinModule } = process;\nexport const m = getBuiltinModule('node:module');` },
      { label: 'destructured createRequire alias', src: `${baseImport}\nconst { createRequire: cr } = obj;\nexport const m = cr(import.meta.url)('${AD_PLATFORM_PKG}');` },
      { label: 'destructured require from globalThis cast', src: `${baseImport}\nconst { require: req } = globalThis as Record<string, any>;\nexport const m = req('${AD_PLATFORM_PKG}');` },
      { label: 'computed destructuring on globalThis', src: `${baseImport}\nconst k = 'require';\nconst { [k]: req } = globalThis;\nexport const m = req('${AD_PLATFORM_PKG}');` },
      { label: 'TS cast container computed access', src: `${baseImport}\nconst k = 'require';\nexport const m = (globalThis as any)[k]('${AD_PLATFORM_PKG}');` },
      { label: 'TS cast require', src: `${baseImport}\nexport const m = (require as any)('${AD_PLATFORM_PKG}');` },
      { label: 'TS non-null require', src: `${baseImport}\nexport const m = require!('${AD_PLATFORM_PKG}');` },
      { label: 'TS satisfies require', src: `${baseImport}\nexport const m = (require satisfies Function)('${AD_PLATFORM_PKG}');` },
      { label: 'optional chain globalThis?.require', src: `${baseImport}\nexport const m = globalThis?.require('${AD_PLATFORM_PKG}');` },
      { label: 'optional chain process?.getBuiltinModule', src: `${baseImport}\nexport const m = process?.getBuiltinModule('node:module');` },
      { label: 'parenthesized computed property', src: `${baseImport}\nexport const m = globalThis[('require')]('${AD_PLATFORM_PKG}');` },
      { label: 'indirect .call on getBuiltinModule', src: `${baseImport}\nexport const m = process.getBuiltinModule.call(process, 'node:module');` },
      { label: 'indirect .bind on createRequire', src: `${baseImport}\nexport const m = createRequire.bind(null)(import.meta.url)('${AD_PLATFORM_PKG}');` },
      { label: 'arrow returning require', src: `${baseImport}\nconst get = () => require;\nexport const m = get()('${AD_PLATFORM_PKG}');` },
      { label: 'function returning process.getBuiltinModule', src: `${baseImport}\nfunction get() { return process.getBuiltinModule; }\nexport const m = get()('node:module');` },
      { label: 'array element getBuiltinModule', src: `${baseImport}\nexport const m = [process.getBuiltinModule][0]('node:module');` },
      { label: 'Reflect.apply with require', src: `${baseImport}\nexport const m = Reflect.apply(require, null, ['${AD_PLATFORM_PKG}']);` },
      { label: 'new Function dynamic import', src: `${baseImport}\nexport const load = new Function('p', 'return import(p)');` },
      { label: 'Function() dynamic import', src: `${baseImport}\nexport const load = Function('p', 'return import(p)');` },
      { label: 'eval() dynamic import', src: `${baseImport}\nexport const load = eval("import('${AD_PLATFORM_PKG}')");` },
      { label: 'indirect (0, eval) dynamic import', src: `${baseImport}\nexport const load = (0, eval)("import('${AD_PLATFORM_PKG}')");` },
      { label: 'string-literal key destructuring eval', src: `${baseImport}\nconst { 'eval': e } = obj;\nexport const load = e("import('${AD_PLATFORM_PKG}')");` },
      { label: 'string-literal key destructuring getBuiltinModule', src: `${baseImport}\nconst { 'getBuiltinModule': g } = obj;\nexport const m = g('node:module');` },
      { label: 'array destructuring lvalue computed index eval', src: `${baseImport}\nconst box: Record<string, number> = {};\n[box[eval("import('${AD_PLATFORM_PKG}')")]] = [1];` },
      { label: 'object destructuring lvalue computed index eval', src: `${baseImport}\nconst box: Record<string, number> = {};\n({ a: box[eval("import('${AD_PLATFORM_PKG}')")] } = { a: 1 });` },
      { label: 'for-of destructuring lvalue computed index eval', src: `${baseImport}\nconst box: Record<string, number> = {};\nfor ([box[eval("import('${AD_PLATFORM_PKG}')")]] of [[1]]) {}` },
      { label: 'import getBuiltinModule from node:process', src: `${baseImport}\nimport { getBuiltinModule } from 'node:process';\nexport const m = getBuiltinModule('node:module');` },
      { label: 'import vm from node:vm', src: `${baseImport}\nimport vm from 'node:vm';\nexport const m = vm;` },
      { label: 'function .constructor dynamic import', src: `${baseImport}\nexport const load = (() => {}).constructor('p', 'return import(p)');` },
      { label: 'function ["constructor"] dynamic import', src: `${baseImport}\nexport const load = (() => {})['constructor']('p', 'return import(p)');` },
      { label: 'destructured constructor', src: `${baseImport}\nconst { constructor: C } = (() => {});\nexport const load = C('p', 'return import(p)');` },
      { label: 'aliased globalThis container', src: `${baseImport}\nconst g = globalThis;\nconst k = 'require';\nexport const m = g[k]('${AD_PLATFORM_PKG}');` },
      { label: 'Reflect.get globalThis eval', src: `${baseImport}\nexport const e = Reflect.get(globalThis, 'eval');` },
      { label: 'aliased global container', src: `${baseImport}\nconst g = global;\nconst k = 'require';\nexport const m = (g as any)[k]('${AD_PLATFORM_PKG}');` },
      { label: 'cast global computed eval', src: `${baseImport}\nexport const load = (global as any)['ev' + 'al']("import('${AD_PLATFORM_PKG}')");` },
      { label: 'Reflect.get global eval', src: `${baseImport}\nexport const e = Reflect.get(global, 'eval');` },
    ];
    for (const { label, src } of dynamicCases) {
      expect(collectDynamicModuleLoads(src).length, label).toBeGreaterThan(0);
      expect(singleAdPlatformImport(src), label).toBe(false);
      expect(() => pauseNamedImports(src), label).toThrow(/Unexpected dynamic import or require/);
    }
  });

  it('gives the pause job the narrowed pausers and the broker alone, opens the token once from the connection and never touches a platform call but the pause', () => {
    const job = code('apps/kernel/src/ads-pause.ts');
    expect(job.match(/\.open\(/g)).toHaveLength(1);
    expect(job).toContain("'kernel.channel.credential'");
    expect(job).not.toMatch(/\.(verify|accounts|read\w*|create\w*|setStatus|findByTag|resolveTargeting|revokeToken)\(/);
    expect(job).not.toMatch(/\b(ACTIVE|PAUSED|ARCHIVED)\b/);
    expect(job).not.toMatch(/\b(activate|unpause|resume)\w*\s*\(/i);
    expect(pauseNamedImports(read('apps/kernel/src/ads-pause.ts')).sort()).toEqual(['AdPauser']);
    // Nothing it logs or records carries the secret.
    for (const line of read('apps/kernel/src/ads-pause.ts').split('\n').filter((l) => /console\.(log|warn|error|info|debug)/.test(l))) expect(line, line).not.toMatch(/secret|envelope|token|sealed/i);
    const worker = read('apps/kernel/src/worker.ts');
    const start = worker.indexOf('boss.work<AdsPauseJob | { sweep: true }>(QUEUES.adsPause');
    const end = worker.indexOf('boss.schedule(QUEUES.adsPause');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = worker.slice(start, end);
    expect([...block.matchAll(/deps\.channels\??\.(\w+)/g)].map((m) => m[1]).sort()).toEqual([]);
    expect(block).toContain('pausers: adPausers');
    expect(block).not.toMatch(/deps\.channels(?!\??\.)/);
    expect(block).not.toMatch(/\badWriters\b|\badRevokers\b|\badPlatforms\b/);
  });

  it('keeps the module free of the platform and of any status that could un-pause', () => {
    for (const path of ['modules/ads/src/launch-pause.ts', 'modules/ads/src/launch-pause-policy.ts']) {
      const file = code(path);
      expect(file, path).not.toMatch(/@ludy\/ad-platform|\bfetch\b|\bhttps?:\/\//);
      // The platform's status words are upper case; the module's `'active'` is a channel connection's own status, a different word for a different thing.
      expect(file, path).not.toMatch(/\b(ACTIVE|PAUSED|ARCHIVED)\b/);
      expect(file, path).not.toMatch(/\b(activate|unpause|resume)\w*\s*\(/i);
    }
    // The pause commands are the system's alone, and the stop is a person's and only stops.
    const commands = code('modules/ads/src/launch-pause.ts');
    expect(commands).toMatch(/name: 'ads\.pause\.begin'[\s\S]*?access: 'system'/);
    expect(commands).toMatch(/name: 'ads\.pause\.record'[\s\S]*?access: 'system'/);
    expect(commands).toMatch(/name: 'ads\.launch\.stop'[\s\S]*?risk: 'R2'[\s\S]*?sideEffect: 'external'/);
  });
});

describe('what stops a launch, and what is fed by it (#2296, W2-4a)', () => {
  it('has every command that stops started launches write the event of the pause, once for each', () => {
    const callers = naming('stopStartedLaunches(').filter((p) => p !== 'modules/ads/src/launch-ledger.ts');
    expect(callers).toEqual(['modules/ads/src/launch-pause.ts', 'modules/ads/src/write-connection.ts', 'modules/ads/src/write.ts']);
    for (const path of callers) {
      const file = code(path);
      const stops = count(file, 'await stopStartedLaunches(');
      // One loop that writes the event for each launch stopped, with the event named as a literal (the job-egress invariant reads the names from the source).
      expect(count(file, "ctx.emit('ads.pause.queued'"), path).toBe(stops);
      // And each call is followed at once by its own loop, so an emit cannot move to another command of the file and still pass.
      expect([...file.matchAll(/await stopStartedLaunches\([^\n]*\n\s*for \(const \w+ of \w+\) await ctx\.emit\('ads\.pause\.queued', \{ launchId: \w+\.id, adAccountId: \w+\.adAccountId \}\);/g)], path).toHaveLength(stops);
    }
    // The job's own stop of a launch a condition stopped while it ran writes it too.
    expect(code('modules/ads/src/launch-run.ts')).toContain("ctx.emit('ads.pause.queued'");
    // And the one event is sent to the queue by the relay alone, with ids only.
    const worker = code('apps/kernel/src/worker.ts');
    expect(worker).toMatch(/row\.type === 'ads\.pause\.queued'/);
    expect(worker).toMatch(/boss\.send\(QUEUES\.adsPause, \{ orgId: row\.org_id, launchId \} satisfies AdsPauseJob/);
  });

  it('pauses before it revokes in the revoke sweep, with the one sealed copy it opens, and revokes only once the pause has had its say', () => {
    const sweep = code('apps/kernel/src/ads-revoke.ts');
    // Order in the file's one attempt: the copy is opened, the pause runs, a shared grant ends, and only then the revoke is called.
    const open = sweep.indexOf('deps.broker.open(');
    const paused = sweep.indexOf('await pausedFirst(deps, row, secret, revoker)');
    const shared = sweep.indexOf("if (shared) return { kind: 'done', how: 'shared_grant' }");
    const revoke = sweep.indexOf('revoker.revokeToken(secret)');
    expect(open).toBeGreaterThan(-1);
    expect(paused).toBeGreaterThan(open);
    expect(shared).toBeGreaterThan(paused);
    expect(revoke).toBeGreaterThan(shared);
    expect(count(sweep, 'revoker.revokeToken('), 'one revoke call').toBe(1);
    // The pause waits for a launch that is not paused, for another account of the same person, and for a page it has not read.
    const pending = code('modules/ads/src/launch-pause.ts');
    expect(pending).toContain('grantor_hash');
    expect(pending).toContain('lastChance');
  });

  it('names the queue in the schema, the worker and the migration only, with the egress of the ad platform and nothing else, and the definers where they are used', () => {
    expect(naming('QUEUES.adsPause')).toEqual(['apps/kernel/src/jobs-schema.ts', 'apps/kernel/src/worker.ts']);
    expect(code('apps/kernel/src/jobs-schema.ts')).toMatch(/\[QUEUES\.adsPause\]: \['provider:ad_platform'\]/);
    const migration = readdirSync(join(ROOT, 'supabase/migrations')).find((f) => f.endsWith('_crove_ads_launch_pause.sql'));
    expect(migration).toBeDefined();
    expect(read(`supabase/migrations/${migration}`)).toContain("crove_jobs.create_queue('ads-pause'");
    // The claim and the settlement of a wind-down are called by the commands of the pause only, and the safety net by the worker's sweep only.
    expect(naming('wind_down_take')).toEqual(['modules/ads/src/launch-pause.ts']);
    expect(naming('wind_down_settle')).toEqual(['modules/ads/src/launch-pause.ts']);
    expect(naming('wind_down_requeue')).toEqual(['apps/kernel/src/worker.ts']);
    // The sweep is a schedule with no data, never retried by the queue.
    expect(code('apps/kernel/src/worker.ts')).toMatch(/boss\.schedule\(QUEUES\.adsPause, ADS_PAUSE_SWEEP_CRON, \{ sweep: true \}, \{[^}]*retryLimit: 0/);
  });
});
