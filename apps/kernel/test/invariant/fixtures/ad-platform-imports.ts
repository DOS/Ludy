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

function staticString(node: unknown): string | null {
  if (!node || typeof node !== 'object') return null;
  const n = node as AstNode;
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

function visitAst(node: unknown, visit: (n: AstNode) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) visitAst(item, visit);
    return;
  }
  const ast = node as AstNode;
  if (typeof ast.type === 'string') visit(ast);
  for (const [key, value] of Object.entries(ast)) {
    if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
    if (value && typeof value === 'object') visitAst(value, visit);
  }
}

const DYNAMIC_LOAD_CALLEES = new Set(['require', 'createRequire', 'getBuiltinModule']);
const MODULE_PKG_SPECIFIERS = new Set(['module', 'node:module']);
const GLOBAL_OR_MODULE_CONTAINERS = new Set(['globalThis', 'window', 'self', 'module', 'process']);

function unwrapExpr(node: unknown): AstNode | null {
  let cur = node;
  while (cur && typeof cur === 'object') {
    const n = cur as AstNode;
    if (n.type === 'ParenthesizedExpression') {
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

function memberPropertyName(node: AstNode): string | null {
  if (node.type !== 'MemberExpression') return null;
  if (!node.computed && node.property && typeof node.property === 'object') {
    const prop = node.property as AstNode;
    if (prop.type === 'Identifier' && typeof prop.name === 'string') return prop.name;
  }
  if (node.computed) return staticString(node.property);
  return null;
}

function isDynamicLoaderRef(node: unknown): string | null {
  const n = unwrapExpr(node);
  if (!n) return null;
  if (n.type === 'Identifier' && typeof n.name === 'string' && (n.name === 'require' || n.name === 'createRequire')) {
    return n.name;
  }
  if (n.type === 'MemberExpression') {
    const obj = unwrapExpr(n.object);
    const prop = memberPropertyName(n);
    if (prop && DYNAMIC_LOAD_CALLEES.has(prop)) return prop;
    if (obj?.type === 'Identifier' && typeof obj.name === 'string') {
      if (obj.name === 'require') return 'require';
      if (GLOBAL_OR_MODULE_CONTAINERS.has(obj.name) && n.computed && prop === null) return `${obj.name}[computed]`;
    }
  }
  return null;
}

/** Finds dynamic or computed `import(...)`, `require(...)`, `createRequire(...)`, and `node:module` loader usage in TS/JS source. */
export function collectDynamicModuleLoads(src: string): string[] {
  const program = parseAst(src, { lang: 'ts' } as never) as unknown as AstNode;
  const loads: string[] = [];
  visitAst(program, (node) => {
    if (node.type === 'ImportExpression') {
      const specifier = staticString(node.source);
      loads.push(specifier ? `import(${specifier})` : 'import(computed)');
      return;
    }
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration') {
      const specifier = staticString(node.source);
      if (specifier && MODULE_PKG_SPECIFIERS.has(specifier)) loads.push(`import(${specifier})`);
      return;
    }
    if (node.type === 'ImportSpecifier') {
      const imported = node.imported as { name?: unknown; value?: unknown } | undefined;
      const importedName = typeof imported?.name === 'string' ? imported.name : typeof imported?.value === 'string' ? imported.value : '';
      if (importedName === 'createRequire') loads.push('createRequire');
      return;
    }
    if (node.type === 'TSImportType') {
      if (staticString(node.source) === null) loads.push('ts-import(computed)');
      return;
    }
    if (node.type === 'TSExternalModuleReference') {
      const specifier = staticString(node.expression);
      loads.push(specifier ? `require(${specifier})` : 'require(computed)');
      return;
    }
    if (node.type === 'CallExpression') {
      const loader = isDynamicLoaderRef(node.callee);
      if (loader) loads.push(`${loader}()`);
      return;
    }
    if (node.type === 'VariableDeclarator') {
      const loader = isDynamicLoaderRef(node.init);
      if (loader) loads.push(loader);
      return;
    }
    if (node.type === 'AssignmentExpression') {
      const loader = isDynamicLoaderRef(node.right);
      if (loader) loads.push(loader);
      return;
    }
    if (node.type === 'Property') {
      const loader = isDynamicLoaderRef(node.value);
      if (loader) loads.push(loader);
    }
  });
  return loads;
}

/** Parses TS/JS source with Vite's AST parser and extracts real module import/export/require/import() edges. */
export function collectModuleImports(src: string): ModuleImportRecord[] {
  const program = parseAst(src, { lang: 'ts' } as never) as unknown as AstNode;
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
      const callee = node.callee as AstNode | undefined;
      const isRequire =
        (callee?.type === 'Identifier' && callee.name === 'require') ||
        (callee?.type === 'MemberExpression' &&
          (callee.object as AstNode | undefined)?.type === 'Identifier' &&
          (callee.object as AstNode).name === 'require' &&
          (callee.property as AstNode | undefined)?.type === 'Identifier' &&
          (callee.property as AstNode).name === 'resolve');
      if (isRequire) {
        const specifier = staticString(node.arguments[0]);
        if (specifier) records.push({ specifier, names: ['require'], valueNames: ['require'] });
      }
    }
  });
  return records;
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
  const dynamicLoads = collectDynamicModuleLoads(src);
  if (dynamicLoads.length > 0) {
    throw new Error(`Unexpected dynamic import or require: ${dynamicLoads.join(', ')}`);
  }
  const records = collectModuleImports(src);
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
