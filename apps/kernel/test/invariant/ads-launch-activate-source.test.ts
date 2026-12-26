// SPDX-License-Identifier: AGPL-3.0-only
// The source pins of the activation (ADR-0043 points 4 and 5, issue #2296, W2-4b; the database's own pins are in apps/kernel/test/ads.db.test.ts, "retry and activation (W2-4b)"). The activation is the one place
// that starts spend, so the code that can do it is a short list: the activation job is given a frozen view of the platform with `activate` and `readStatus` and nothing else,
// built apart from the launch writers; the status ACTIVE is sent from one file; the writers' `setStatus` still takes `paused` and `archived` only; the job calls the platform
// only after the begin command that re-checked the stop conditions, the plan and the caps, and for the object that command named; and the queue, the worker block and the relay
// that feed it are the ones this slice adds. They read the sources, so a second caller of an activation, a view that gets another call, or a worker block that reaches the
// writers fails here before it reaches review. Keep this directory self-contained.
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
const codeNaming = (pattern: RegExp) => ALL.filter((path) => pattern.test(code(path))).sort();

const ACTIVATOR_FILES = new Set([
  'packages/ad-platform/src/meta-activate.ts',
  'packages/ad-platform/src/google-activate.ts',
  'packages/ad-platform/src/tiktok-activate.ts',
  'packages/ad-platform/src/x-activate.ts',
]);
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

describe('what may start spend at the platform (#2296, W2-4b)', () => {
  it('sends the status ACTIVE from one file, and the writers\' setStatus still takes paused and archived only', () => {
    const activeFiles = codeNaming(/\bACTIVE\b/).filter((p) => p.startsWith('packages/ad-platform/') || p.startsWith('apps/') || p.startsWith('modules/'));
    expect(activeFiles).toContain('packages/ad-platform/src/meta-activate.ts');
    expect(activeFiles.filter((p) => !ACTIVATOR_FILES.has(p))).toEqual([]);
    const meta = code('packages/ad-platform/src/meta-write.ts');
    expect([...meta.matchAll(/'(PAUSED|ARCHIVED)'/g)].map((m) => m[1])).toEqual(['PAUSED', 'PAUSED', 'ARCHIVED']);
    // The writer's own type has no way to ask for more.
    expect(code('packages/ad-platform/src/writer.ts')).toMatch(/status: 'paused' \| 'archived'\): Promise<void>/);
    // The activation is not a method of the writer, and the writers' classes do not carry it.
    expect(WRITER_FILES).toContain('packages/ad-platform/src/meta-write.ts');
    expect(WRITER_FILES).toContain('packages/ad-platform/src/sandbox-write.ts');
    expect(code('packages/ad-platform/src/writer.ts')).not.toMatch(/\bactivate\w*\s*\(/i);
    for (const path of WRITER_FILES) {
      expect(code(path), path).not.toMatch(/\bactivate\w*\s*\(/i);
    }
  });

  it('gives the activation job a frozen view of two calls, built apart from the launch writers, and the creating view cannot reach it', () => {
    const view = code('packages/ad-platform/src/activators.ts').replace(/^import .*$/gm, '');
    expect(view).toContain('return Object.freeze({');
    const named = new Set([...view.matchAll(/\bactivator\.(\w+)/g)].map((m) => m[1]));
    expect([...named].sort()).toEqual(['activate', 'readStatus']);
    expect(view).not.toMatch(/revokeToken|setStatus|fetch|create/);
    // Only the platform package builds one, and the map of a deployment is built in one place, from the config.
    expect(naming('activatorOf(')).toEqual(['packages/ad-platform/src/activators.ts', 'packages/ad-platform/src/launch-writers.ts']);
    expect(naming('adActivators(')).toEqual(['apps/kernel/src/kernel.ts', 'packages/ad-platform/src/launch-writers.ts']);
    expect(naming('new MetaAdActivator(')).toEqual(['packages/ad-platform/src/launch-writers.ts']);
    expect(naming('new SandboxAdActivator(')).toEqual(['packages/ad-platform/src/launch-writers.ts']);
    for (const ctor of ['GoogleAdActivator', 'TikTokAdActivator', 'XAdActivator']) {
      expect(naming(`new ${ctor}(`).filter((p) => p !== 'packages/ad-platform/src/launch-writers.ts'), ctor).toEqual([]);
    }
    expect(code('apps/kernel/src/kernel.ts')).toMatch(/adActivators: adActivatorsOf\(config\)/);
    // Live views are built only where the live switch is on, the same switch as their writers, which a public deployment refuses.
    assertLiveLaunchGate(read('apps/kernel/src/kernel.ts'), 'adActivatorsOf', 'adActivators');
    // The launch job and the pause job are not given it, and the activation job is not given their views.
    for (const path of ['apps/kernel/src/ads-launch.ts', 'apps/kernel/src/ads-pause.ts', 'apps/kernel/src/ads-pause-run.ts', 'apps/kernel/src/ads-revoke.ts']) {
      expect(code(path), path).not.toMatch(/adActivators|AdActivator|runAdsActivate/);
    }
    const job = code('apps/kernel/src/ads-activate.ts');
    expect(job).not.toMatch(/LaunchWriter|AdPauser|AdRevoker|\.setStatus\(|createCampaign|createAdSet|createCreative|createAd\(|revokeToken|findByTag/);
  });

  it('calls the platform to switch on only after the begin command that re-checked everything, for the object that command named, and opens the token once', () => {
    const job = code('apps/kernel/src/ads-activate.ts');
    // One call site of the switch, in the one function that runs a begun step, after the loop's begin; the object is the one begin handed out.
    expect(naming('.activate(').filter((p) => p.startsWith('apps/') || p.startsWith('modules/'))).toEqual(['apps/kernel/src/ads-activate.ts']);
    expect(job.match(/activator\.activate\(/g)).toHaveLength(1);
    expect(job).toContain("'ads.activate.begin'");
    expect(job).toContain('const target = { level: work.level, id: work.objectId };');
    // The step runs only for work begin returned: the loop returns on `none` and passes the work to the step.
    expect(job).toMatch(/if \(work\.action === 'none'\) return[^\n]*\n[\s\S]*runStep\(deps, job, activator, work\)/);
    // The token: opened once, with the broker, from the credential query that refuses a connection that is not active or whose connector may not use it.
    expect(job.match(/broker\.open\(/g)).toHaveLength(1);
    expect(job).toContain("'kernel.channel.credential'");
    for (const line of job.split('\n').filter((l) => /console\.(log|warn|error|info|debug)/.test(l))) expect(line, line).not.toMatch(/secret|envelope|token|sealed/i);
    expect(job).not.toMatch(/execute[^;]*\bsecret\b/);
    // The commands: begin is the system's and declared external (it writes the pause event and decides the call), record is the system's R1; the retry is an owner's or an admin's.
    const commands = code('modules/ads/src/launch-activate.ts');
    expect(commands).toMatch(/name: 'ads\.activate\.begin',[\s\S]*?risk: 'R2',\s*sideEffect: 'external',\s*access: 'system'/);
    expect(commands).toMatch(/name: 'ads\.activate\.record',[\s\S]*?risk: 'R1',\s*sideEffect: 'internal',\s*access: 'system'/);
    expect(commands).toMatch(/name: 'ads\.launch\.retry',[\s\S]*?risk: 'R2',\s*sideEffect: 'external',\s*access: MANAGERS/);
    // Begin re-checks, before the ledger row of a call is made, the stop conditions, the plan, the flight and the caps, and only the launch's own recorded objects are named.
    const begin = commands.slice(commands.indexOf("name: 'ads.activate.begin'"), commands.indexOf("name: 'ads.activate.record'"));
    const order: Array<string | RegExp> = [
      'stopConditionOf(',
      'planHash(',
      'todayIn(',
      'launchCapsProblems(',
      /\.selectFrom\('(?:crove|ludy)_ads\.ad_object'\)/,
      /insertInto\('(?:crove|ludy)_kernel\.external_call'\)/,
    ];
    let at = -1;
    for (const part of order) {
      let next = -1;
      if (typeof part === 'string') {
        next = begin.indexOf(part);
      } else {
        const match = part.exec(begin);
        next = match?.index ?? -1;
      }
      expect(next, String(part)).toBeGreaterThan(at);
      at = next;
    }
    expect(begin).toContain('lockedSetting(ctx)');
    expect(begin).not.toMatch(/findByTag|slotOfName|tag\b.*objectId/);
  });
});

describe('what feeds the activation (#2296, W2-4b)', () => {
  it('names the queue in the schema, the worker and the migration only, with the egress of the ad platform and nothing else', () => {
    expect(naming('QUEUES.adsActivate')).toEqual(['apps/kernel/src/jobs-schema.ts', 'apps/kernel/src/worker.ts']);
    expect(code('apps/kernel/src/jobs-schema.ts')).toMatch(/\[QUEUES\.adsActivate\]: \['provider:ad_platform'\]/);
    const migration = readdirSync(join(ROOT, 'supabase/migrations')).find((f) => f.endsWith('_crove_ads_launch_activation.sql'));
    expect(migration).toBeDefined();
    expect(read(`supabase/migrations/${migration}`)).toContain("crove_jobs.create_queue('ads-activate'");
    // The worker block reads the activators and the broker alone, never the writers, the pausers or the revokers.
    const worker = read('apps/kernel/src/worker.ts');
    const start = worker.indexOf('boss.work<AdsActivateJob | { sweep: true }>(QUEUES.adsActivate');
    const end = worker.indexOf('boss.schedule(QUEUES.adsActivate');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = worker.slice(start, end);
    expect(block).not.toMatch(/adWriters|adPausers|adRevokers|adPlatforms/);
    expect(block).not.toMatch(/deps\.channels(?!\?\.adActivators)/);
    // The relay sends it with ids only, for the one event the launch job writes when the objects are created.
    const relay = code('apps/kernel/src/worker.ts');
    expect(relay).toMatch(/row\.type === 'ads\.activate\.queued'/);
    expect(relay).toMatch(/boss\.send\(QUEUES\.adsActivate, \{ orgId: row\.org_id, launchId \} satisfies AdsActivateJob/);
  });

  it('writes the event that queues the activation from the launch job\'s begin (declared external) and nowhere a person or a record can', () => {
    const writers = codeNaming(/ctx\.emit\('ads\.activate\.queued'/);
    expect(writers).toEqual(['modules/ads/src/launch-run.ts']);
    const run = code('modules/ads/src/launch-run.ts');
    const begin = run.slice(run.indexOf("name: 'ads.launch.begin'"), run.indexOf("name: 'ads.launch.record'"));
    expect(begin).toContain("ctx.emit('ads.activate.queued'");
    expect(begin).toMatch(/risk: 'R2',\s*sideEffect: 'external'/);
    // The sweep that writes it again is the worker's definer, in the migration only.
    expect(naming("'ads.activate.queued'").filter((p) => p.endsWith('.sql'))).toEqual([]);
    const migration = readdirSync(join(ROOT, 'supabase/migrations')).find((f) => f.endsWith('_crove_ads_launch_activation.sql')) as string;
    expect(read(`supabase/migrations/${migration}`)).toContain("'ads.activate.queued'");
  });

  it('keeps ACTIVE, the activation calls and the status record out of the files the W2-3 pins name, and what Ludy set a record nothing here reads', () => {
    for (const path of [...WRITER_FILES, 'packages/ad-platform/src/launch-writers.ts', 'apps/kernel/src/ads-launch.ts', 'modules/ads/src/launch-run.ts', 'modules/ads/src/launch-steps.ts']) {
      expect(code(path), path).not.toMatch(/\bACTIVE\b/);
    }
    for (const path of ['apps/kernel/src/ads-activate.ts', 'modules/ads/src/launch-activate.ts', 'modules/ads/src/launch-activation.ts']) {
      expect(code(path), path).not.toMatch(/configured_?status|configuredStatus/);
    }
  });
});
