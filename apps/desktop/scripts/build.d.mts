// SPDX-License-Identifier: AGPL-3.0-only
// Type declarations for apps/desktop/scripts/build.mjs for TypeScript tests.
export function resolveDefaultLudyUrlArg(raw?: string | null): string | null;
export function resolveDefaultLudyApiUrlArg(raw?: string | null, defaultLudyUrl?: string | null): string | null;
export function stampDefaultLudyUrl(jsCode: string, defaultLudyUrl: string | null): string;
export function stampDefaultLudyApiUrl(jsCode: string, defaultLudyApiUrl: string | null): string;
export function parseBuildArgs(argv?: readonly string[]): {
  version: string | undefined;
  defaultLudyUrl: string | null | undefined;
  defaultLudyApiUrl?: string | null | undefined;
};
export function build(
  versionOrOptions?:
    | string
    | {
        version?: string | undefined;
        defaultLudyUrl?: string | null | undefined;
        defaultLudyApiUrl?: string | null | undefined;
        macNativeHelper?: string | null | undefined;
      },
): Promise<{
  stage: string;
  version: string;
  defaultLudyUrl: string | null;
  defaultLudyApiUrl: string | null;
}>;
