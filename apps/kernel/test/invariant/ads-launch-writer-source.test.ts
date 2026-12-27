// SPDX-License-Identifier: AGPL-3.0-only
// The source pins of the launch writer (ADR-0043 points 2 to 5, issue #2296, W2-3; the database's own pins are in ads-launch-writer.db.test.ts): the launch job is
// given a frozen view of the platform's writer with the calls of a launch and nothing else; no source in the app, the modules or the kernel can change an object's
// status at the platform (nothing un-pauses at this slice); the column that records what Ludy set (`ad_object.configured_status`) is a record and is never read by
// the job or by anything that decides a platform call; the token reaches one call in one file and never a log, an error or a command; and the switch that lets
// the worker reach Meta is off by default and refused on a public deployment. They read the sources, so a new caller of a status change, a job that reads the
// record, or a log line with the token fails here before it reaches review. Keep this directory self-contained.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAst } from 'vitest/node';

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

const WRITER_CALLERS = new Set(['packages/ad-platform/src/launch-writers.ts', 'packages/ad-platform/src/revokers.ts']);
const WRITER_FILES = ['meta', 'sandbox', 'google', 'tiktok', 'x']
  .map((p) => `packages/ad-platform/src/${p}-write.ts`)
  .filter((p) => ALL.includes(p));

interface AstNode {
  type: string;
  [key: string]: unknown;
}

const TS_EXPR_WRAPPERS = new Set([
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
]);

function unwrapAst(node: unknown): AstNode | null {
  let cur = node;
  while (cur && typeof cur === 'object') {
    const n = cur as AstNode;
    if (n.type === 'ParenthesizedExpression' || TS_EXPR_WRAPPERS.has(n.type)) {
      cur = n.expression;
      continue;
    }
    return n;
  }
  return null;
}

function asNodes(value: unknown): AstNode[] {
  return Array.isArray(value) ? (value as AstNode[]) : [];
}

function isIdent(node: unknown, name: string): boolean {
  const n = unwrapAst(node);
  return n?.type === 'Identifier' && n.name === name;
}

function isMember(node: unknown, obj: string, prop: string): boolean {
  const n = unwrapAst(node);
  return n?.type === 'MemberExpression' && n.computed === false && isIdent(n.object, obj) && isIdent(n.property, prop);
}

function isStringLit(node: unknown, value: string): boolean {
  const n = unwrapAst(node);
  return n?.type === 'Literal' && n.value === value;
}

function isLiveLaunchEq(node: unknown, op: '===' | '!=='): boolean {
  const n = unwrapAst(node);
  if (n?.type !== 'BinaryExpression' || n.operator !== op) return false;
  return (
    (isMember(n.left, 'config', 'ADS_LIVE_LAUNCH') && isStringLit(n.right, 'true')) ||
    (isStringLit(n.left, 'true') && isMember(n.right, 'config', 'ADS_LIVE_LAUNCH'))
  );
}

function isLiveLaunchAndGuard(node: unknown): boolean {
  const n = unwrapAst(node);
  if (!n) return false;
  if (isLiveLaunchEq(n, '===')) return true;
  if (n.type === 'LogicalExpression' && n.operator === '&&') {
    return isLiveLaunchAndGuard(n.left);
  }
  return false;
}

function isSandboxExpr(node: unknown): boolean {
  const n = unwrapAst(node);
  if (!n) return false;
  if (isIdent(n, 'sandbox') || isMember(n, 'config', 'ADS_SANDBOX')) return true;
  return (
    n.type === 'BinaryExpression' &&
    n.operator === '===' &&
    ((isMember(n.left, 'config', 'ADS_SANDBOX') && isStringLit(n.right, 'true')) ||
      (isStringLit(n.left, 'true') && isMember(n.right, 'config', 'ADS_SANDBOX')))
  );
}

function isSandboxOnlyObject(node: unknown): boolean {
  const n = unwrapAst(node);
  if (n?.type !== 'ObjectExpression') return false;
  for (const prop of asNodes(n.properties)) {
    if (prop.type !== 'Property' || prop.computed !== false || !isIdent(prop.key, 'sandbox') || !isSandboxExpr(prop.value)) {
      return false;
    }
  }
  return true;
}

function isEmptyObject(node: unknown): boolean {
  const n = unwrapAst(node);
  return n?.type === 'ObjectExpression' && asNodes(n.properties).length === 0;
}

function isSingleIdentCall(node: unknown, fnName: string, argName: string): boolean {
  const n = unwrapAst(node);
  if (n?.type !== 'CallExpression' || !isIdent(n.callee, fnName)) return false;
  const args = asNodes(n.arguments);
  return args.length === 1 && isIdent(args[0], argName);
}

function isSandboxConstDecl(stmt: unknown): boolean {
  const n = unwrapAst(stmt);
  if (n?.type !== 'VariableDeclaration') return false;
  const decls = asNodes(n.declarations);
  if (decls.length !== 1) return false;
  const decl = decls[0];
  return decl?.type === 'VariableDeclarator' && isIdent(decl.id, 'sandbox') && isSandboxExpr(decl.init);
}

function singleReturnArg(node: unknown): AstNode | null {
  const n = unwrapAst(node);
  if (!n) return null;
  if (n.type === 'ReturnStatement') return unwrapAst(n.argument);
  if (n.type === 'BlockStatement') {
    const body = asNodes(n.body);
    if (body.length === 1 && body[0]?.type === 'ReturnStatement') return unwrapAst(body[0].argument);
  }
  return null;
}

function containsMetaSecret(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((item) => containsMetaSecret(item));
  const n = node as AstNode;
  if (isMember(n, 'config', 'CHANNEL_META_ADS_WRITE_APP_SECRET')) return true;
  if (typeof n.type === 'string' && n.type.startsWith('TS') && !TS_EXPR_WRAPPERS.has(n.type)) return false;
  for (const [key, value] of Object.entries(n)) {
    if (key === 'type' || key === 'loc' || key === 'start' || key === 'end' || key === 'typeAnnotation' || key === 'returnType' || key === 'typeArguments' || key === 'typeParameters') continue;
    if (containsMetaSecret(value)) return true;
  }
  return false;
}

function findFnStmts(program: AstNode, name: string): AstNode[] | null {
  for (const stmt of asNodes(program.body)) {
    const fn =
      stmt.type === 'FunctionDeclaration'
        ? stmt
        : stmt.type === 'ExportNamedDeclaration' && (stmt.declaration as AstNode | null)?.type === 'FunctionDeclaration'
          ? (stmt.declaration as AstNode)
          : null;
    if (fn && isIdent(fn.id, name) && (fn.body as AstNode | null)?.type === 'BlockStatement') {
      return asNodes((fn.body as AstNode).body);
    }
  }
  return null;
}

function assertSafeOptionsObject(node: unknown, label: string): void {
  const obj = unwrapAst(node);
  expect(obj?.type, `${label}: expected options object`).toBe('ObjectExpression');
  let guardedSpreads = 0;
  let hasMeta = false;
  for (const prop of asNodes(obj?.properties)) {
    if (prop.type === 'Property' && prop.computed === false && isIdent(prop.key, 'sandbox') && isSandboxExpr(prop.value)) {
      continue;
    }
    if (prop.type === 'SpreadElement') {
      const cond = unwrapAst(prop.argument);
      if (cond?.type === 'ConditionalExpression' && isLiveLaunchAndGuard(cond.test) && isEmptyObject(cond.alternate)) {
        guardedSpreads += 1;
        if (containsMetaSecret(cond)) hasMeta = true;
        continue;
      }
    }
    expect(false, `${label}: ungated option outside ADS_LIVE_LAUNCH === 'true'`).toBe(true);
  }
  expect(guardedSpreads, `${label}: expected ADS_LIVE_LAUNCH === 'true' guarded spread`).toBeGreaterThan(0);
  expect(hasMeta, `${label}: expected Meta behind ADS_LIVE_LAUNCH gate`).toBe(true);
}

function assertLiveHelperStmts(stmts: AstNode[]): void {
  let idx = 0;
  if (isSandboxConstDecl(stmts[idx])) idx += 1;
  const rest = stmts.slice(idx);
  expect(rest.length, 'adLiveWriteOptions: empty body').toBeGreaterThan(0);
  const first = rest[0];
  if (first?.type === 'IfStatement' && isLiveLaunchEq(first.test, '!==')) {
    const retArg = singleReturnArg(first.consequent);
    expect(Boolean(retArg && isSandboxOnlyObject(retArg)), 'adLiveWriteOptions: early return must be sandbox-only object').toBe(true);
    expect(containsMetaSecret([first.alternate, ...rest.slice(1)]), 'adLiveWriteOptions: expected Meta behind early ADS_LIVE_LAUNCH guard').toBe(true);
    return;
  }
  if (rest.length === 1 && rest[0]?.type === 'ReturnStatement') {
    assertSafeOptionsObject(rest[0].argument, 'adLiveWriteOptions');
    return;
  }
  if (first?.type === 'IfStatement' && isLiveLaunchEq(first.test, '===')) {
    const fallback =
      rest.length === 1 && first.alternate
        ? singleReturnArg(first.alternate)
        : rest.length === 2 && !first.alternate
          ? singleReturnArg(rest[1])
          : null;
    if (fallback && isSandboxOnlyObject(fallback)) {
      expect(containsMetaSecret(first.consequent), 'adLiveWriteOptions: expected Meta inside ADS_LIVE_LAUNCH === true branch').toBe(true);
      return;
    }
  }
  if (first?.type === 'VariableDeclaration' && rest.length >= 3) {
    const decls = asNodes(first.declarations);
    const decl = decls.length === 1 ? decls[0] : undefined;
    const varName = decl?.type === 'VariableDeclarator' && (decl.id as AstNode | null)?.type === 'Identifier' ? String((decl.id as AstNode).name) : null;
    const last = rest[rest.length - 1];
    const middle = rest.slice(1, -1);
    if (
      varName &&
      isSandboxOnlyObject(decl?.init) &&
      last?.type === 'ReturnStatement' &&
      isIdent(last.argument, varName) &&
      middle.every((s) => s.type === 'IfStatement' && isLiveLaunchAndGuard(s.test) && !s.alternate)
    ) {
      expect(containsMetaSecret(middle), 'adLiveWriteOptions: expected Meta inside guarded if block').toBe(true);
      return;
    }
  }
  expect(false, 'adLiveWriteOptions: body must strictly gate all live providers behind ADS_LIVE_LAUNCH === "true"').toBe(true);
}

function assertLiveLaunchGate(kernelSource: string, factoryFn: string, builderFn: string): void {
  const program = parseAst(kernelSource, { lang: 'ts' } as never) as unknown as AstNode;
  const stmts = findFnStmts(program, factoryFn);
  expect(stmts, factoryFn).not.toBeNull();
  const body = stmts as AstNode[];
  let idx = 0;
  if (isSandboxConstDecl(body[idx])) idx += 1;
  expect(body.length - idx, `${factoryFn}: expected single return`).toBe(1);
  const ret = body[idx];
  expect(ret?.type, factoryFn).toBe('ReturnStatement');
  const call = unwrapAst(ret?.argument);
  expect(call?.type === 'CallExpression' && isIdent(call.callee, builderFn), `${factoryFn}: must return ${builderFn}(...)`).toBe(true);
  const args = asNodes(call?.arguments);
  expect(args, factoryFn).toHaveLength(1);
  const arg = unwrapAst(args[0]);
  if (isSingleIdentCall(arg, 'adLiveWriteOptions', 'config')) {
    const helper = findFnStmts(program, 'adLiveWriteOptions');
    expect(helper, 'adLiveWriteOptions').not.toBeNull();
    assertLiveHelperStmts(helper as AstNode[]);
    return;
  }
  if (arg?.type === 'ObjectExpression') {
    const props = asNodes(arg.properties);
    const hasHelperSpread = props.some((p) => p.type === 'SpreadElement' && isSingleIdentCall(p.argument, 'adLiveWriteOptions', 'config'));
    if (hasHelperSpread) {
      for (const prop of props) {
        if (prop.type === 'Property' && prop.computed === false && isIdent(prop.key, 'sandbox') && isSandboxExpr(prop.value)) continue;
        if (prop.type === 'SpreadElement' && isSingleIdentCall(prop.argument, 'adLiveWriteOptions', 'config')) continue;
        expect(false, `${factoryFn}: unexpected option outside adLiveWriteOptions(config)`).toBe(true);
      }
      const helper = findFnStmts(program, 'adLiveWriteOptions');
      expect(helper, 'adLiveWriteOptions').not.toBeNull();
      assertLiveHelperStmts(helper as AstNode[]);
      return;
    }
  }
  assertSafeOptionsObject(arg, factoryFn);
}

describe('what the launch job may reach of the platform\'s writer (#2296, W2-3)', () => {
  it('is given the narrowed launch view, built by one function from a writer, and nothing of the writer', () => {
    // The code of the file, without its imports (which name the file `writer.ts`).
    const view = code('packages/ad-platform/src/launch-writers.ts').replace(/^import .*$/gm, '');
    // The view is a frozen object of closures, and the only members it names of a writer are the calls of a launch.
    expect(view).toContain('return Object.freeze({');
    const named = new Set([...view.matchAll(/\bwriter\.(\w+)/g)].map((m) => m[1]));
    expect([...named].sort()).toEqual(['capabilities', 'createAd', 'createAdSet', 'createCampaign', 'createCreative', 'findByTag', 'resolveTargeting', 'verify']);
    expect(view).not.toMatch(/revokeToken|setStatus|fetch/);
    // The worker's deps carry the view's type, built from the config in the kernel, and the job's handler reads the field and the broker alone.
    expect(code('apps/kernel/src/kernel.ts')).toMatch(/adWriters: adWritersOf\(config\)/);
    const worker = read('apps/kernel/src/worker.ts');
    const start = worker.indexOf('boss.work<AdsLaunchJob | { sweep: true }>(QUEUES.adsLaunch');
    const end = worker.indexOf('boss.schedule(QUEUES.adsLaunch');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = worker.slice(start, end);
    expect(block).not.toMatch(/deps\.channels(?!\??\.)/);
    expect(block).not.toMatch(/\bchannels\b(?!\??\.)/);
    // The whole writer is built in one place and the launch view in one other.
    expect(naming('launchWriterOf(')).toEqual(['packages/ad-platform/src/launch-writers.ts']);
    expect(naming('adLaunchWriters(')).toEqual(['apps/kernel/src/kernel.ts', 'packages/ad-platform/src/launch-writers.ts']);
    expect(naming('new MetaAdWriter(')).toEqual(['packages/ad-platform/src/launch-writers.ts', 'packages/ad-platform/src/revokers.ts']);
    for (const ctor of ['GoogleAdWriter', 'TikTokAdWriter', 'XAdWriter']) {
      expect(naming(`new ${ctor}(`).filter((p) => !WRITER_CALLERS.has(p)), ctor).toEqual([]);
    }
  });

  it('names the queue in the schema, the worker and the migration only, with the egress of the ad platform and nothing else', () => {
    expect(naming('QUEUES.adsLaunch')).toEqual(['apps/kernel/src/jobs-schema.ts', 'apps/kernel/src/worker.ts']);
    expect(code('apps/kernel/src/jobs-schema.ts')).toMatch(/\[QUEUES\.adsLaunch\]: \['provider:ad_platform'\]/);
    // The migration is found by its name, not its version (a version moves when the migration is rebased on main).
    const migration = readdirSync(join(ROOT, 'supabase/migrations')).find((f) => f.endsWith('_crove_ads_launch_writer.sql'));
    expect(migration).toBeDefined();
    expect(read(`supabase/migrations/${migration}`)).toContain("crove_jobs.create_queue('ads-launch'");
    // The job is sent by the relay with ids only (the org and the launch), for the one event the approval writes.
    const worker = code('apps/kernel/src/worker.ts');
    expect(worker).toMatch(/row\.type === 'ads\.launch\.queued'/);
    expect(worker).toMatch(/boss\.send\(QUEUES\.adsLaunch, \{ orgId: row\.org_id, launchId \} satisfies AdsLaunchJob/);
  });
});

describe('nothing un-pauses at this slice (#2296, W2-3)', () => {
  it('has no caller of a status change anywhere outside the platform package, and the package\'s writers name no status but paused and archived', () => {
    // `setStatus(` is called by no source of the app, the modules or the kernel (a later slice adds the one with its own approval and stop path).
    expect(naming('.setStatus(').filter((p) => !p.startsWith('packages/ad-platform/'))).toEqual([]);
    expect(WRITER_FILES).toContain('packages/ad-platform/src/meta-write.ts');
    expect(WRITER_FILES).toContain('packages/ad-platform/src/sandbox-write.ts');
    for (const path of [...WRITER_FILES, 'packages/ad-platform/src/launch-writers.ts', 'apps/kernel/src/ads-launch.ts', 'modules/ads/src/launch-run.ts', 'modules/ads/src/launch-steps.ts']) {
      const file = code(path);
      expect(file, path).not.toMatch(/\bACTIVE\b/);
      expect(file, path).not.toMatch(/\b(activate|unpause|resume)\w*\s*\(/i);
    }
    // What touches the platform names no `active` status either (the commands read the status of a channel connection, which is a different word for a different thing).
    for (const path of [...WRITER_FILES, 'packages/ad-platform/src/launch-writers.ts', 'apps/kernel/src/ads-launch.ts']) {
      expect(code(path), path).not.toMatch(/['"`]active['"`]/);
    }
    // No platform writer may spell an enabled status literal when creating objects.
    for (const path of WRITER_FILES) {
      expect(code(path), path).not.toMatch(/\b(ENABLED|ENABLE|OPERATION_STATUS_ENABLE)\b/);
    }
    // Every create of the Meta writer goes through the one call site that sets the status last.
    const meta = code('packages/ad-platform/src/meta-write.ts');
    expect(meta).toContain("{ ...fields, status: 'PAUSED' }");
    expect([...meta.matchAll(/'(PAUSED|ARCHIVED)'/g)].map((m) => m[1])).toEqual(['PAUSED', 'PAUSED', 'ARCHIVED']);
  });

  it('keeps what Ludy set (ad_object.configured_status) a record: no job and no command reads it to decide a platform call, and nothing but the database writes it', () => {
    // Which sources name the column: the manifest that classifies it, the generated and refined types, and nothing that decides a call.
    expect(naming('configured_status')).toEqual(['modules/ads/src/manifest.ts', 'packages/db/src/generated/database.ts', 'packages/db/src/schema.ts']);
    for (const path of ['apps/kernel/src/ads-launch.ts', 'modules/ads/src/launch-run.ts', 'modules/ads/src/launch-steps.ts', 'packages/ad-platform/src/launch-writers.ts', ...WRITER_FILES]) {
      expect(code(path), path).not.toMatch(/configured_?status|configuredStatus/);
    }
    // The job's one read of the objects is the slots and the platform's ids (which step is next, what the next create needs), never a status.
    expect(code('modules/ads/src/launch-run.ts')).toContain(".select(['slot', 'external_id'])");
  });
});

describe('what the job does with the token (#2296, W2-3)', () => {
  it('opens it once per step, with the broker, in the one file, and passes it to the narrowed view\'s calls and nothing else', () => {
    expect(naming('.open(').filter((p) => p === 'apps/kernel/src/ads-launch.ts')).toEqual(['apps/kernel/src/ads-launch.ts']);
    const file = code('apps/kernel/src/ads-launch.ts');
    expect(file.match(/broker\.open\(/g)).toHaveLength(1);
    // The secret goes to the writer's calls only: never into a command's input, a log line or an error.
    for (const line of file.split('\n').filter((l) => /console\.(log|warn|error|info|debug)/.test(l))) expect(line, line).not.toMatch(/secret|envelope|token|sealed/i);
    expect(file).not.toMatch(/execute[^;]*\bsecret\b/);
    expect(file).not.toMatch(/new (Error|AdPlatformError)\([^)]*secret/);
    // It reads the credential through the kernel's query (which refuses a connection that is not active or whose connector may not use it), not the database.
    expect(file).toContain("'kernel.channel.credential'");
    expect(file).not.toMatch(/token_seal|credential_get|FROM (?:crove|ludy)_kernel\.credential/);
  });
});

describe('the switch that lets the worker reach Meta (#2296, W2-3)', () => {
  it('is off by default, builds Meta\'s writer only when it is on, and is refused on a public deployment', () => {
    const config = code('apps/kernel/src/config.ts');
    expect(config).toMatch(/ADS_LIVE_LAUNCH: z\.enum\(\['true', 'false'\]\)\.default\('false'\)/);
    expect(config).toMatch(/config\.ADS_LIVE_LAUNCH === 'true'\) \{\s*throw new Error/);
    assertLiveLaunchGate(read('apps/kernel/src/kernel.ts'), 'adWritersOf', 'adLaunchWriters');
    // The compose file does not turn it on.
    expect(read('docker-compose.yml')).not.toMatch(/ADS_LIVE_LAUNCH:\s*['"]?true/);
  });
});
