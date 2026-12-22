// SPDX-License-Identifier: AGPL-3.0-only
// Type stripping for the tests that read a source file as the JavaScript the build ships. Node has it in `node:module`;
// Bun (the nightly canary, #2872) does not, so there Bun's own transpiler stands in.
import * as nodeModule from 'node:module';

type BunGlobal = { Transpiler: new (options: { loader: 'ts' }) => { transformSync(code: string): string } };

export function stripTypes(source: string): string {
  const strip = nodeModule.stripTypeScriptTypes as typeof nodeModule.stripTypeScriptTypes | undefined;
  if (strip) return strip(source, { mode: 'strip' });
  const bun = (globalThis as { Bun?: BunGlobal }).Bun;
  if (!bun) throw new Error('This runtime cannot strip TypeScript types');
  return new bun.Transpiler({ loader: 'ts' }).transformSync(source);
}
