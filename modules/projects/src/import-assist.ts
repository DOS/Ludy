// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36D Slice 3 (#11628): Read-only source query for Metered @Vy Import Cleanup & Smart
// Column/Status Mapping Assistant.
// Evaluates caller RBAC (viewer denied AI spend -> deterministic fallback only), vy.use,
// kill switches, and projects AI budget under caller RLS, while bounding headers/samples/statuses.
// Strictly read-only: zero DB writes and zero raw PII persisted or logged.
import {
  PROJECT_IMPORT_ASSIST_CELL_CHARS_MAX,
  PROJECT_IMPORT_ASSIST_HEADER_CHARS_MAX,
  PROJECT_IMPORT_ASSIST_HEADERS_MAX,
  PROJECT_IMPORT_ASSIST_SAMPLE_ROWS_MAX,
  PROJECT_IMPORT_ASSIST_STATUS_CHARS_MAX,
  PROJECT_IMPORT_ASSIST_STATUSES_MAX,
  zProjectImportAssistInput,
  type ProjectImportAssistFormat,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryDef } from '@ludy/kernel-runtime';
import { loadProjectsAiMeta } from './roadmap.ts';
import { READERS, userOf } from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

export interface ProjectImportAssistSource {
  locale: 'vi' | 'en';
  format: ProjectImportAssistFormat;
  headers: string[];
  sampleRows: string[][];
  distinctStatuses: string[];
  duplicateCount: number;
  overdueCount: number;
  totalRowCount: number | null;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const projectImportAssistSource = defineQuery({
  name: 'projects.import_assist.source',
  input: zProjectImportAssistInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectImportAssistSource> => {
    // Reject non-human/non-user actors (bot/agent/MCP/extension) so only signed-in human org members invoke.
    userOf(ctx.actor);

    const vyAccess = await checkProjectsVyAccess(ctx, { requireNotes: false });
    const aiMeta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);

    // Viewers (and members without vy.use) get aiAllowed=false so the kernel orchestrator
    // returns 100% deterministic VI/EN alias mapping with ZERO AI token spend.
    const aiAllowed = ctx.role !== 'viewer' && vyAccess.reason !== 'forbidden';
    const aiStopped = vyAccess.reason === 'paused' || aiMeta.aiStopped;
    const aiBudgetSpent = vyAccess.reason === 'budget' || aiMeta.aiBudgetSpent;

    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const format: ProjectImportAssistFormat = input.format ?? 'unknown';

    const headers: string[] = [];
    const keptIndices: number[] = [];
    const seenHeaders = new Set<string>();
    const boundedHeaders = input.headers.slice(0, PROJECT_IMPORT_ASSIST_HEADERS_MAX);
    for (let i = 0; i < boundedHeaders.length; i += 1) {
      const clean = (boundedHeaders[i] ?? '').trim().slice(0, PROJECT_IMPORT_ASSIST_HEADER_CHARS_MAX);
      if (!clean || seenHeaders.has(clean)) continue;
      seenHeaders.add(clean);
      headers.push(clean);
      keptIndices.push(i);
    }

    const sampleRows = (input.sampleRows ?? [])
      .slice(0, PROJECT_IMPORT_ASSIST_SAMPLE_ROWS_MAX)
      .map((row) =>
        keptIndices.map((origIdx) =>
          (row[origIdx] ?? '').slice(0, PROJECT_IMPORT_ASSIST_CELL_CHARS_MAX),
        ),
      );

    const distinctStatuses = (input.distinctStatuses ?? [])
      .slice(0, PROJECT_IMPORT_ASSIST_STATUSES_MAX)
      .map((s) => s.trim().slice(0, PROJECT_IMPORT_ASSIST_STATUS_CHARS_MAX))
      .filter((s) => s.length > 0);

    return {
      locale,
      format,
      headers,
      sampleRows,
      distinctStatuses,
      duplicateCount: input.duplicateCount ?? 0,
      overdueCount: input.overdueCount ?? 0,
      totalRowCount: input.totalRowCount ?? null,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
    };
  },
});

export const projectImportAssistQueries: QueryDef<unknown, unknown>[] = [
  projectImportAssistSource,
] as unknown as QueryDef<unknown, unknown>[];
