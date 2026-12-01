// SPDX-License-Identifier: AGPL-3.0-only
import { parseAst } from 'vitest/node';

interface AstNode {
  type: string;
  [key: string]: unknown;
}

export interface ModuleImportRecord {
  specifier: string;
  names: string[];
  valueNames: string[];
}

const DYNAMIC_LOAD_IDENTIFIERS = new Set(['require', 'createRequire', 'getBuiltinModule', 'eval', 'Function']);
const GLOBAL_OR_MODULE_CONTAINERS = new Set(['globalThis', 'global', 'window', 'self', 'module', 'process']);
const BANNED_VALUE_IDENTIFIERS = new Set([...DYNAMIC_LOAD_IDENTIFIERS, ...GLOBAL_OR_MODULE_CONTAINERS]);
const BANNED_MEMBER_PROPS = new Set([...DYNAMIC_LOAD_IDENTIFIERS, 'constructor']);
const MODULE_PKG_SPECIFIERS = new Set(['module', 'node:module', 'process', 'node:process', 'vm', 'node:vm']);
const TS_EXPRESSION_WRAPPERS = new Set([
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
]);
const NON_TYPE_TS_NODES = new Set([
  ...TS_EXPRESSION_WRAPPERS,
  'TSExternalModuleReference',
  'TSImportType',
]);
const VALUE_SKIP_PARENT_KEYS = new Set(['id', 'label', 'exported']);

interface WalkContext {
  inType: boolean;
  inBinding: boolean;
  parent: AstNode | null;
  parentKey: string;
}

function unwrapExpr(node: unknown): AstNode | null {
  let cur = node;
  while (cur && typeof cur === 'object') {
    const n = cur as AstNode;
    if (
      n.type === 'ParenthesizedExpression' ||
      n.type === 'ChainExpression' ||
      TS_EXPRESSION_WRAPPERS.has(n.type)
    ) {
      cur = n.expression;
      continue;
    }
    if (n.type === 'SequenceExpression' && Array.isArray(n.expressions) && n.expressions.length > 0) {
      cur = n.expressions[n.expressions.length - 1];
      continue;
    }
    return n;
  }
  return null;
}

function staticString(node: unknown): string | null {
  const n = unwrapExpr(node);
  if (!n) return null;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (
    n.type === 'TemplateLiteral' &&
    Array.isArray(n.expressions) &&
    n.expressions.length === 0 &&
    Array.isArray(n.quasis) &&
    n.quasis.length === 1
  ) {
    const quasi = n.quasis[0] as { value?: { cooked?: unknown } } | undefined;
    return typeof quasi?.value?.cooked === 'string' ? quasi.value.cooked : null;
  }
  return null;
}

function matchesPackage(specifier: string, pkgName: string): boolean {
  return specifier === pkgName || specifier.startsWith(`${pkgName}/`);
}

function parseSource(src: string): AstNode {
  return parseAst(src, { lang: 'ts' } as never) as unknown as AstNode;
}

function visitAst(node: unknown, visit: (n: AstNode, ctx: WalkContext) => void, ctx: WalkContext = { inType: false, inBinding: false, parent: null, parentKey: '' }): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) visitAst(item, visit, ctx);
    return;
  }
  const ast = node as AstNode;
  if (typeof ast.type === 'string') visit(ast, ctx);
  const childTypeBase = ctx.inType || (typeof ast.type === 'string' && ast.type.startsWith('TS') && !NON_TYPE_TS_NODES.has(ast.type));
  for (const [key, value] of Object.entries(ast)) {
    if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
    if (!value || typeof value !== 'object') continue;
    let inType = childTypeBase;
    if (!inType && (key === 'typeAnnotation' || key === 'typeArguments' || key === 'typeParameters' || key === 'returnType' || key === 'superTypeArguments' || key === 'implements')) {
      inType = true;
    }
    let inBinding = false;
    if (ast.type === 'VariableDeclarator' && key === 'id') {
      inBinding = true;
    } else if ((ast.type === 'FunctionDeclaration' || ast.type === 'FunctionExpression' || ast.type === 'ArrowFunctionExpression') && key === 'params') {
      inBinding = true;
    } else if (ast.type === 'CatchClause' && key === 'param') {
      inBinding = true;
    } else if (ast.type === 'AssignmentExpression' && key === 'left') {
      const left = value as AstNode;
      inBinding = left.type === 'ObjectPattern' || left.type === 'ArrayPattern';
    } else if ((ast.type === 'ForInStatement' || ast.type === 'ForOfStatement') && key === 'left') {
      const left = value as AstNode;
      inBinding = left.type === 'Identifier' || left.type === 'ObjectPattern' || left.type === 'ArrayPattern';
    } else if (ast.type === 'ArrayPattern' && key === 'elements') {
      inBinding = true;
    } else if (ast.type === 'ObjectPattern' && key === 'properties') {
      inBinding = true;
    } else if (ast.type === 'Property' && key === 'value' && ctx.parent?.type === 'ObjectPattern') {
      inBinding = true;
    } else if (ast.type === 'AssignmentPattern' && key === 'left') {
      inBinding = true;
    } else if (ast.type === 'RestElement' && key === 'argument' && ctx.inBinding) {
      inBinding = true;
    }
    visitAst(value, visit, { inType, inBinding, parent: ast, parentKey: key });
  }
}

function memberPropertyName(node: AstNode): string | null {
  if (node.type !== 'MemberExpression') return null;
  if (!node.computed && node.property && typeof node.property === 'object') {
    const prop = node.property as AstNode;
    if (prop.type === 'Identifier' && typeof prop.name === 'string') return prop.name;
  }
  if (node.computed) return staticString(node.property);
  return null;
}

function isDynamicLoaderMember(node: AstNode): string | null {
  const obj = unwrapExpr(node.object);
  const prop = memberPropertyName(node);
  if (prop && BANNED_MEMBER_PROPS.has(prop)) return prop;
  if (obj?.type === 'Identifier' && typeof obj.name === 'string') {
    if (obj.name === 'require' || obj.name === 'createRequire') return obj.name;
    if (GLOBAL_OR_MODULE_CONTAINERS.has(obj.name) && node.computed && prop === null) return `${obj.name}[computed]`;
  }
  return null;
}

function checkObjectPattern(pattern: AstNode, sourceContainer: string | null, loads: Set<string>): void {
  const properties = Array.isArray(pattern.properties) ? (pattern.properties as AstNode[]) : [];
  for (const prop of properties) {
    if (prop.type !== 'Property') continue;
    if (!prop.computed && prop.key && typeof prop.key === 'object') {
      const keyNode = prop.key as AstNode;
      const keyName =
        keyNode.type === 'Identifier' && typeof keyNode.name === 'string'
          ? keyNode.name
          : staticString(keyNode);
      if (keyName && BANNED_MEMBER_PROPS.has(keyName)) {
        loads.add(keyName);
      }
      continue;
    }
    if (prop.computed) {
      const keyName = staticString(prop.key);
      if (keyName && BANNED_MEMBER_PROPS.has(keyName)) {
        loads.add(keyName);
      } else if (keyName === null && sourceContainer) {
        loads.add(`${sourceContainer}[computed]`);
      }
    }
  }
}

function isValueIdentifierSkip(ctx: WalkContext): boolean {
  const { parent, parentKey } = ctx;
  if (!parent) return false;
  if (VALUE_SKIP_PARENT_KEYS.has(parentKey)) return true;
  if (parent.type === 'ImportSpecifier' || parent.type === 'ImportDefaultSpecifier' || parent.type === 'ImportNamespaceSpecifier') return true;
  if (parent.type === 'MemberExpression' && parentKey === 'property' && !parent.computed) return true;
  if ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parentKey === 'key' && !parent.computed) return true;
  return false;
}

function collectDynamicModuleLoadsFromAst(program: AstNode): string[] {
  const loads = new Set<string>();
  visitAst(program, (node, ctx) => {
    if (node.type === 'ImportExpression') {
      const specifier = staticString(node.source);
      loads.add(specifier ? `import(${specifier})` : 'import(computed)');
      return;
    }
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration') {
      const specifier = staticString(node.source);
      if (specifier && MODULE_PKG_SPECIFIERS.has(specifier)) loads.add(`import(${specifier})`);
      return;
    }
    if (node.type === 'ImportSpecifier') {
      const imported = node.imported as { name?: unknown; value?: unknown } | undefined;
      const importedName = typeof imported?.name === 'string' ? imported.name : typeof imported?.value === 'string' ? imported.value : '';
      if (BANNED_VALUE_IDENTIFIERS.has(importedName)) loads.add(importedName);
      return;
    }
    if (node.type === 'TSImportType') {
      if (staticString(node.source) === null) loads.add('ts-import(computed)');
      return;
    }
    if (node.type === 'TSExternalModuleReference') {
      const specifier = staticString(node.expression);
      loads.add(specifier ? `require(${specifier})` : 'require(computed)');
      return;
    }
    if (ctx.inType) return;
    if (node.type === 'ObjectPattern') {
      let container: string | null = null;
      if (ctx.parent?.type === 'VariableDeclarator' && ctx.parentKey === 'id') {
        const init = unwrapExpr(ctx.parent.init);
        if (init?.type === 'Identifier' && typeof init.name === 'string' && GLOBAL_OR_MODULE_CONTAINERS.has(init.name)) container = init.name;
      } else if (ctx.parent?.type === 'AssignmentExpression' && ctx.parentKey === 'left') {
        const right = unwrapExpr(ctx.parent.right);
        if (right?.type === 'Identifier' && typeof right.name === 'string' && GLOBAL_OR_MODULE_CONTAINERS.has(right.name)) container = right.name;
      }
      checkObjectPattern(node, container, loads);
      return;
    }
    if (node.type === 'MemberExpression') {
      const loader = isDynamicLoaderMember(node);
      if (loader) loads.add(loader);
      return;
    }
    if (node.type === 'Identifier' && typeof node.name === 'string' && BANNED_VALUE_IDENTIFIERS.has(node.name)) {
      if (!ctx.inBinding && !isValueIdentifierSkip(ctx)) loads.add(node.name);
    }
  });
  return [...loads];
}

/** Finds dynamic or computed `import(...)`, `require(...)`, `createRequire(...)`, `getBuiltinModule`, `eval`, `Function`, and `node:module` loader usage in TS/JS source. */
export function collectDynamicModuleLoads(src: string): string[] {
  return collectDynamicModuleLoadsFromAst(parseSource(src));
}

function collectModuleImportsFromAst(program: AstNode): ModuleImportRecord[] {
  const records: ModuleImportRecord[] = [];
  visitAst(program, (node) => {
    if (node.type === 'ImportDeclaration') {
      const specifier = staticString(node.source);
      if (!specifier) return;
      const specifiers = Array.isArray(node.specifiers) ? (node.specifiers as AstNode[]) : [];
      if (specifiers.length === 0) {
        records.push({ specifier, names: ['side-effect'], valueNames: node.importKind === 'type' ? [] : ['side-effect'] });
        return;
      }
      const names: string[] = [];
      const valueNames: string[] = [];
      for (const spec of specifiers) {
        let importedName = '';
        if (spec.type === 'ImportSpecifier') {
          const imported = spec.imported as { name?: unknown; value?: unknown } | undefined;
          importedName = typeof imported?.name === 'string' ? imported.name : typeof imported?.value === 'string' ? imported.value : '';
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          importedName = '*';
        } else if (spec.type === 'ImportDefaultSpecifier') {
          importedName = 'default';
        }
        if (!importedName) continue;
        names.push(importedName);
        if (node.importKind !== 'type' && spec.importKind !== 'type') {
          valueNames.push(importedName);
        }
      }
      records.push({ specifier, names, valueNames });
      return;
    }
    if (node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration') {
      const specifier = staticString(node.source);
      if (specifier) records.push({ specifier, names: ['export'], valueNames: node.exportKind === 'type' ? [] : ['export'] });
      return;
    }
    if (node.type === 'ImportExpression') {
      const specifier = staticString(node.source);
      if (specifier) records.push({ specifier, names: ['dynamic'], valueNames: ['dynamic'] });
      return;
    }
    if (node.type === 'TSImportType') {
      const specifier = staticString(node.source);
      if (specifier) records.push({ specifier, names: ['ts-import'], valueNames: [] });
      return;
    }
    if (node.type === 'TSExternalModuleReference') {
      const specifier = staticString(node.expression);
      if (specifier) records.push({ specifier, names: ['import-equals'], valueNames: ['import-equals'] });
      return;
    }
    if (node.type === 'CallExpression' && Array.isArray(node.arguments) && node.arguments.length > 0) {
      const callee = unwrapExpr(node.callee);
      const isRequire =
        (callee?.type === 'Identifier' && callee.name === 'require') ||
        (callee?.type === 'MemberExpression' &&
          unwrapExpr(callee.object)?.type === 'Identifier' &&
          (unwrapExpr(callee.object) as AstNode).name === 'require' &&
          memberPropertyName(callee) === 'resolve');
      if (isRequire) {
        const specifier = staticString(node.arguments[0]);
        if (specifier) records.push({ specifier, names: ['require'], valueNames: ['require'] });
      }
    }
  });
  return records;
}

/** Parses TS/JS source with Vite's AST parser and extracts real module import/export/require/import() edges. */
export function collectModuleImports(src: string): ModuleImportRecord[] {
  return collectModuleImportsFromAst(parseSource(src));
}

/** Returns AST-verified import records matching a workspace package root or any subpath. */
export function pkgImportMatches(src: string, pkgName: string, records = collectModuleImports(src)): ModuleImportRecord[] {
  return records.filter((record) => matchesPackage(record.specifier, pkgName));
}

/** Extracts named imports from an exact package root, rejecting any subpath import, dynamic import, or require. */
export function exactPkgNamedImports(
  src: string,
  pkgName: string,
): { names: string[]; valueNames: string[] } {
  const program = parseSource(src);
  const dynamicLoads = collectDynamicModuleLoadsFromAst(program);
  if (dynamicLoads.length > 0) {
    throw new Error(`Unexpected dynamic import or require: ${dynamicLoads.join(', ')}`);
  }
  const records = collectModuleImportsFromAst(program);
  const matched = pkgImportMatches(src, pkgName, records);
  const subpath = matched.find((record) => record.specifier !== pkgName);
  if (subpath) {
    throw new Error(`Unexpected subpath import from ${subpath.specifier}`);
  }
  return {
    names: matched.flatMap((record) => record.names),
    valueNames: matched.flatMap((record) => record.valueNames),
  };
}
