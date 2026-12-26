// SPDX-License-Identifier: AGPL-3.0-only
// Node/Vitest fallback; Vite replaces this module with the pre-extracted JSON slice at build/dev time (#12172).
import { extractChunkFromCatalog } from '../../chunk-manifest.ts';
import { en } from '../../messages/en.ts';

export default extractChunkFromCatalog(en as unknown as Record<string, unknown>, 'kernel-errors');
