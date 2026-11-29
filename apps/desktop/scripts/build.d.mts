// SPDX-License-Identifier: AGPL-3.0-only
// Type declarations for apps/desktop/scripts/build.mjs for TypeScript tests.
export function resolveDefaultLudyUrlArg(raw?: string | null): string | null;
export function stampDefaultLudyUrl(jsCode: string, defaultLudyUrl: string | null): string;
export function parseBuildArgs(argv?: readonly string[]): { version: string | undefined; defaultLudyUrl: string | null | undefined };
export function build(versionOrOptions?: string | { version?: string; defaultLudyUrl?: string | null }): Promise<{
  stage: string;
  version: string;
  defaultLudyUrl: string | null;
}>;
