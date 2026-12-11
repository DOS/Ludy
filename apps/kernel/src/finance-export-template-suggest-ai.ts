// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestration for AI-assisted custom Excel export template builder (Wave 68b, #8066).
// Runs Tier 1 deterministic Vietnamese/English header & description mapping first, then optional Tier 2
// metered Ly AI fallback strictly OUTSIDE any DB transaction, rate-limited by DraftBudget, and scoped
// by inFinance's withAiScope. Never writes to the database: returns a previewable draft only.
import type { InboxReader } from '@ludy/agent';
import { suggestExportTemplateDeterministic } from '@ludy/module-finance';
import {
  EXPORT_FIELD_KEYS_BY_VOUCHER_KIND,
  EXPORT_TEMPLATE_MAX_COLUMNS,
  zExportTemplateSuggestResult,
  type CanonicalVoucherFieldKey,
  type ExportTemplateColumn,
  type ExportTemplateSuggestInput,
  type ExportTemplateSuggestResult,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ExportTemplateSuggestAi {
  reader: Pick<InboxReader, 'suggestExportTemplate'> | null;
  budget: DraftBudget;
}

export function exportTemplateSuggestAi(
  reader: ExportTemplateSuggestAi['reader'],
  budget: DraftBudget,
): ExportTemplateSuggestAi {
  return { reader, budget };
}

export async function suggestExportTemplateDraft(
  ai: ExportTemplateSuggestAi,
  orgId: string,
  userId: string,
  input: ExportTemplateSuggestInput,
): Promise<ExportTemplateSuggestResult> {
  const tier1 = suggestExportTemplateDeterministic({
    voucherKind: input.voucherKind,
    prompt: input.prompt,
  });

  const needsAi = tier1.matchedCount < 2 || tier1.unmatchedTokens.length > 0;
  if (!needsAi) {
    return zExportTemplateSuggestResult.parse({
      sheetName: tier1.sheetName,
      dateFormat: tier1.dateFormat,
      columns: tier1.columns,
      source: 'deterministic',
      aiStatus: ai.reader ? 'ok' : 'off',
      unmatchedTokens: [],
    });
  }

  if (!ai.reader) {
    return zExportTemplateSuggestResult.parse({
      sheetName: tier1.sheetName,
      dateFormat: tier1.dateFormat,
      columns: tier1.columns,
      source: 'deterministic',
      aiStatus: 'off',
      unmatchedTokens: tier1.unmatchedTokens,
    });
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return zExportTemplateSuggestResult.parse({
      sheetName: tier1.sheetName,
      dateFormat: tier1.dateFormat,
      columns: tier1.columns,
      source: 'deterministic',
      aiStatus: 'budget_exceeded',
      unmatchedTokens: tier1.unmatchedTokens,
    });
  }

  const allowedFieldKeys = EXPORT_FIELD_KEYS_BY_VOUCHER_KIND[input.voucherKind];
  const allowedSet = new Set<string>(allowedFieldKeys.filter((k) => k !== 'static'));

  try {
    const tier2 = await ai.reader.suggestExportTemplate({
      voucherKind: input.voucherKind,
      prompt: input.prompt,
      allowedFieldKeys,
      language: input.language ?? 'vi',
      maxColumns: EXPORT_TEMPLATE_MAX_COLUMNS,
    });

    if (tier2.aiStatus !== 'ok' || tier2.columns.length === 0) {
      return zExportTemplateSuggestResult.parse({
        sheetName: tier1.sheetName,
        dateFormat: tier1.dateFormat,
        columns: tier1.columns,
        source: 'deterministic',
        aiStatus: tier2.aiStatus,
        unmatchedTokens: tier1.unmatchedTokens,
      });
    }

    const aiColumns: ExportTemplateColumn[] = [];
    const seen = new Set<string>();
    for (const col of tier2.columns) {
      if (!allowedSet.has(col.fieldKey) || seen.has(col.fieldKey)) continue;
      seen.add(col.fieldKey);
      aiColumns.push({
        header: col.header,
        fieldKey: col.fieldKey as CanonicalVoucherFieldKey,
      });
      if (aiColumns.length >= EXPORT_TEMPLATE_MAX_COLUMNS) break;
    }

    if (aiColumns.length > 0 && (tier1.matchedCount < 2 || aiColumns.length >= tier1.matchedCount)) {
      return zExportTemplateSuggestResult.parse({
        sheetName: tier2.sheetName ?? tier1.sheetName,
        dateFormat: tier2.dateFormat ?? tier1.dateFormat,
        columns: aiColumns,
        source: 'ai',
        aiStatus: 'ok',
        unmatchedTokens: [],
      });
    }

    return zExportTemplateSuggestResult.parse({
      sheetName: tier1.sheetName,
      dateFormat: tier1.dateFormat,
      columns: tier1.columns,
      source: 'deterministic',
      aiStatus: 'ok',
      unmatchedTokens: tier1.unmatchedTokens,
    });
  } finally {
    ticket.release();
  }
}
