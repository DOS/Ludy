// SPDX-License-Identifier: AGPL-3.0-only
// The source pins of the read of the platform's object states (issue #3301, plan docs/plan/ads-write.md sections 4 and 9; the database's own pins are in apps/kernel/test/ads.db.test.ts,
// "the platform's object states"). What the platform says of an object is DISPLAY: the job that reads it holds a frozen view with one read call and nothing else, built apart from the
// writers, the pausers and the activators, and the command that records it writes the display columns of the launch's own objects and nothing of the launch, its commitment or the caps. They
// read the sources, so a second caller, a view that gets another call, or a command that reaches further fails here before it reaches review. Keep this directory self-contained.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAst } from 'vitest/node';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SKIP = new Set(['node_modules', 'dist', 'test', 'tests', '.git', '.turbo', 'coverage']);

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
// Code only: the lines that are not comments.
const CODE_CACHE = new Map<string, string>();
const code = (path: string): string => {
  const cached = CODE_CACHE.get(path);
  if (cached !== undefined) return cached;
  const stripped = read(path).split('\n').filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*')).join('\n');
  CODE_CACHE.set(path, stripped);
  return stripped;
};
const codeNaming = (pattern: RegExp) => ALL.filter((path) => pattern.test(code(path))).sort();

const EXTRA_STATE_FILES = ['google', 'tiktok', 'x']
  .map((p) => `packages/ad-platform/src/${p}-state.ts`)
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

describe('what may read the platform\'s object states (#3301)', () => {
  it('gives the state job a frozen view of one call, built apart from the writers, the pausers and the activators', () => {
    const view = code('packages/ad-platform/src/state-readers.ts').replace(/^import .*$/gm, '');
    expect(view).toContain('return Object.freeze({ readStates:');
    // The one call the procedure makes at a platform: the read of one object.
    expect([...new Set([...view.matchAll(/\bsource\.(\w+)/g)].map((m) => m[1]))]).toEqual(['readState']);
    expect(view).not.toMatch(/revokeToken|setStatus|fetch|create|activate|pause/i);
    // Only the platform package builds one, and the map of a deployment is built in one place, from the config.
    expect(codeNaming(/\bstateReaderOf\(/)).toEqual(['packages/ad-platform/src/launch-writers.ts', 'packages/ad-platform/src/state-readers.ts']);
    expect(codeNaming(/\badStateReaders\(/)).toEqual(['apps/kernel/src/kernel.ts', 'packages/ad-platform/src/launch-writers.ts']);
    expect(codeNaming(/new MetaAdStateReader\(/)).toEqual(['packages/ad-platform/src/launch-writers.ts']);
    expect(codeNaming(/new SandboxAdStateReader\(/)).toEqual(['packages/ad-platform/src/launch-writers.ts']);
    for (const ctor of ['GoogleAdStateReader', 'TikTokAdStateReader', 'XAdStateReader']) {
      expect(codeNaming(new RegExp(`new ${ctor}\\(`)).filter((p) => p !== 'packages/ad-platform/src/launch-writers.ts'), ctor).toEqual([]);
    }
    expect(code('apps/kernel/src/kernel.ts')).toMatch(/adStateReaders: adStateReadersOf\(config\)/);
    // Live views are built only where the live switch is on, the same switch as their writers, which a public deployment refuses.
    assertLiveLaunchGate(read('apps/kernel/src/kernel.ts'), 'adStateReadersOf', 'adStateReaders');
    // The platform's read sends GET and nothing else on Meta (and non-Google readers), and forbids mutation methods and paths on all state readers.
    // Google Ads read-only GAQL uses POST googleAds:searchStream or googleAds:search.
    expect(code('packages/ad-platform/src/meta-state.ts')).not.toMatch(/\b(POST|PUT|PATCH|DELETE)\b/);
    for (const path of EXTRA_STATE_FILES) {
      const source = code(path);
      expect(source, path).not.toMatch(/\b(PUT|PATCH|DELETE)\b/);
      expect(source, path).not.toMatch(/mutate|status\/update/i);
      if (path !== 'packages/ad-platform/src/google-state.ts') {
        expect(source, path).not.toMatch(/\bPOST\b/);
      }
    }
    expect(codeNaming(/review_feedback/).filter((p) => p.startsWith('packages/ad-platform/') || p.startsWith('modules/ads/'))).toEqual(['packages/ad-platform/src/meta-state.ts']);
  });

  it('keeps the other jobs away from it, and the state job away from everything that changes an object', () => {
    for (const path of ['apps/kernel/src/ads-launch.ts', 'apps/kernel/src/ads-pause.ts', 'apps/kernel/src/ads-pause-run.ts', 'apps/kernel/src/ads-revoke.ts', 'apps/kernel/src/ads-activate.ts']) {
      expect(code(path), path).not.toMatch(/adStateReaders|AdStateReader|runAdsStateSync/);
    }
    const job = code('apps/kernel/src/ads-state.ts');
    expect(job).not.toMatch(/LaunchWriter|AdPauser|AdRevoker|AdActivator|\.setStatus\(|\.activate\(|createCampaign|createAdSet|createCreative|createAd\(|revokeToken|findByTag/);
    // The platform is read only through the view, once for each launch, and the token is opened once, from the credential query that refuses a connection that is not active.
    expect(job.match(/reader\.readStates\(/g)).toHaveLength(1);
    expect(job.match(/broker\.open\(/g)).toHaveLength(1);
    expect(job).toContain("'kernel.channel.credential'");
    expect(job).toContain("'ads.object.sync_target'");
    expect(job).toContain("'ads.object.sync_state'");
    for (const line of job.split('\n').filter((l) => /console\.(log|warn|error|info|debug)/.test(l))) expect(line, line).not.toMatch(/secret|envelope|token|sealed/i);
    expect(job).not.toMatch(/execute[^;]*\bsecret\b/);
  });

  it('runs in the account\'s sync job only, after the figures, whatever came of them, with the view and the broker alone', () => {
    const worker = read('apps/kernel/src/worker.ts');
    const start = worker.indexOf('boss.work<AdsSyncJob | { sweep: true }>(QUEUES.adsSync');
    const end = worker.indexOf('boss.schedule(QUEUES.adsSync');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = worker.slice(start, end);
    expect(block).toMatch(/try \{[\s\S]*runAdsSync\([\s\S]*\} finally \{[\s\S]*runAdsStateSync\(/);
    expect(block).not.toMatch(/adWriters|adPausers|adRevokers|adActivators/);
    expect(codeNaming(/\brunAdsStateSync\(/)).toEqual(['apps/kernel/src/ads-state.ts', 'apps/kernel/src/worker.ts']);
    // The field of the deployment's channels is named in the WorkerDeps type and in this block, nowhere else in the worker, and in no other file but the kernel's own wiring.
    const body = code('apps/kernel/src/worker.ts');
    const cut = body.indexOf('boss.work<AdsSyncJob | { sweep: true }>(QUEUES.adsSync');
    const cutEnd = body.indexOf('boss.schedule(QUEUES.adsSync');
    const outside = (body.slice(0, cut) + body.slice(cutEnd)).split('\n').filter((l) => !/^\s*adStateReaders\?: Readonly<Record<string, AdStateReader>>;$/.test(l)).join('\n');
    expect(outside).not.toMatch(/adStateReaders/);
    expect(body.match(/adStateReaders\?: Readonly<Record<string, AdStateReader>>;/g)).toHaveLength(1);
    expect(codeNaming(/\badStateReaders\b/)).toEqual(['apps/kernel/src/kernel.ts', 'apps/kernel/src/worker.ts', 'packages/ad-platform/src/launch-writers.ts']);
  });

  it('records the platform\'s answer as display fields of the launch\'s own objects, as the system, and touches nothing of the launch or the caps', () => {
    const commands = code('modules/ads/src/object-state.ts');
    expect(commands).toMatch(/name: 'ads\.object\.sync_state',[\s\S]*?risk: 'R1',\s*sideEffect: 'internal',\s*access: 'system'/);
    expect(commands).toMatch(/name: 'ads\.object\.sync_target',[\s\S]*?access: 'system'/);
    expect(commands).toContain('requireSystem(ctx)');
    // No raw SQL: every statement is built from the typed query builder, so what the platform sent can never reach a statement as text.
    expect(commands).not.toMatch(/\bsql\b/);
    expect(commands).not.toMatch(/from 'kysely'/);
    // The only table it updates is the object's, and only these columns; the launch, the caps and the ledger of commitments are never named for a write.
    const updates = [...commands.matchAll(/updateTable\('([^']+)'\)/g)].map((m) => m[1]);
    expect(updates).toEqual(['ludy_ads.ad_object', 'ludy_kernel.external_call']);
    expect(commands).toMatch(/updateTable\('(?:crove|ludy)_ads\.ad_object'\)\s*\.set\(\{ effective_status: status, review_reason: reason, last_seen_at: ctx\.now, updated_at: ctx\.now \}\)/);
    expect(commands).not.toMatch(/insertInto\('(?:crove|ludy)_ads\.|deleteFrom\(|ctx\.emit\(|stopRunningLaunch|setLaunch|needAttention|launchCapsProblems/);
    // An answer is matched to a recorded object by the platform's id and level; nothing is created from it.
    expect(commands).toContain('rowOf.get(');
    expect(commands).not.toMatch(/insertInto\('(?:crove|ludy)_ads\.ad_object'\)/);
  });
});
