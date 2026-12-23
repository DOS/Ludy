// SPDX-License-Identifier: AGPL-3.0-only
// Virtual module declarations for build-time split locale chunks (apps/app/vite-i18n-split.ts, #12172).
declare module 'virtual:ludy-i18n/*' {
  const chunk: Record<string, unknown>;
  export default chunk;
}
