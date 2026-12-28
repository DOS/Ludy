// SPDX-License-Identifier: AGPL-3.0-only
// Shared oRPC contracts for Wave 33-2 CFO Flash Report 5-line snapshot & Closing Dossier PDF
// (Refs #13539, #13401). All monetary amounts travel strictly as decimal strings (never JS floats).
import { z } from 'zod';
import { zCloseMonth } from './finance-month-close.ts';
import { zId } from './schemas.ts';

export const CLOSING_DOSSIER_PDF_MAX_BYTES = 5 * 1024 * 1024;
export const CLOSING_DOSSIER_PDF_MAX_BASE64 = Math.ceil((CLOSING_DOSSIER_PDF_MAX_BYTES / 3) * 4) + 16;

const zSha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const zNullableMoney = z.string().regex(/^-?\d+(\.\d+)?$/).nullable();

export const CFO_FLASH_SOURCE_KEYS = [
  'revenue',
  'estimated_profit',
  'cash_balance',
  'receivables',
  'payables',
  'tax_payable',
  'cross_audit',
] as const;

export const zFinanceCfoFlashSourceKey = z.enum(CFO_FLASH_SOURCE_KEYS);
export type FinanceCfoFlashSourceKey = z.infer<typeof zFinanceCfoFlashSourceKey>;

export const CFO_FLASH_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'skipped'] as const;
export const zFinanceCfoFlashAiState = z.enum(CFO_FLASH_AI_STATES);
export type FinanceCfoFlashAiState = z.infer<typeof zFinanceCfoFlashAiState>;

export const zFinanceCfoFlashDraftInput = z.object({
  period: zCloseMonth,
  legalEntityId: zId.optional(),
  includeAiNote: z.boolean().optional(),
});
export type FinanceCfoFlashDraftInput = z.infer<typeof zFinanceCfoFlashDraftInput>;

export const zFinanceCfoFlashDraftOut = z.object({
  period: zCloseMonth,
  legalEntityId: zId,
  currency: z.string().regex(/^[A-Z]{3}$/),
  status: z.literal('draft'),
  requiresHumanApproval: z.literal(true),
  autoSent: z.literal(false),
  lines: z.tuple([z.string(), z.string(), z.string(), z.string(), z.string()]),
  text: z.string(),
  missingSources: z.array(zFinanceCfoFlashSourceKey),
  normalizedAmounts: z.object({
    revenue: zNullableMoney,
    estimatedProfit: zNullableMoney,
    cashBalance: zNullableMoney,
    receivables: zNullableMoney,
    payables: zNullableMoney,
    netWorkingDebt: zNullableMoney,
    taxPayable: zNullableMoney,
  }),
  aiNote: z.string().nullable(),
  aiState: zFinanceCfoFlashAiState,
  aiFallback: z.boolean(),
  payloadSha256: zSha256Hex,
});
export type FinanceCfoFlashDraftOut = z.infer<typeof zFinanceCfoFlashDraftOut>;

export const zFinanceClosingDossierInput = z.object({
  period: zCloseMonth,
  legalEntityId: zId.optional(),
});
export type FinanceClosingDossierInput = z.infer<typeof zFinanceClosingDossierInput>;

export const zFinanceClosingDossierPreviewOut = z.object({
  period: zCloseMonth,
  periodFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  periodTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  lockedThrough: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  orgSlug: z.string().max(120),
  legalEntityName: z.string().max(240),
  legalEntityTaxCode: z.string().max(40).nullable(),
  crossAudit: z.object({
    score: z.number().int().min(0).max(100),
    riskBand: z.string().max(40),
    hardBlockers: z.number().int().min(0),
    highCount: z.number().int().min(0),
    mediumCount: z.number().int().min(0),
    lowCount: z.number().int().min(0),
  }),
  explanationCount: z.number().int().min(0),
  receiptCount: z.number().int().min(0),
  archiveHashCount: z.number().int().min(0),
  payloadSha256: zSha256Hex,
  ready: z.boolean(),
});
export type FinanceClosingDossierPreviewOut = z.infer<typeof zFinanceClosingDossierPreviewOut>;

export const zFinanceClosingDossierReadyOut = z.object({
  status: z.literal('ready'),
  filename: z.string().min(1).max(160),
  contentType: z.literal('application/pdf'),
  pdfBase64: z.string().min(1).max(CLOSING_DOSSIER_PDF_MAX_BASE64),
  sha256: zSha256Hex,
  pageCount: z.number().int().min(1).max(100),
  bytes: z.number().int().min(1).max(CLOSING_DOSSIER_PDF_MAX_BYTES),
  payloadSha256: zSha256Hex,
});
export type FinanceClosingDossierReadyOut = z.infer<typeof zFinanceClosingDossierReadyOut>;

export const zFinanceClosingDossierPendingOut = z.object({
  status: z.literal('pending'),
  jobId: zId,
  period: zCloseMonth,
});
export type FinanceClosingDossierPendingOut = z.infer<typeof zFinanceClosingDossierPendingOut>;

export const zFinanceClosingDossierRenderPdfOut = z.discriminatedUnion('status', [
  zFinanceClosingDossierReadyOut,
  zFinanceClosingDossierPendingOut,
]);
export type FinanceClosingDossierRenderPdfOut = z.infer<typeof zFinanceClosingDossierRenderPdfOut>;

export const zFinanceClosingDossierPollInput = z.object({
  jobId: zId,
});
export type FinanceClosingDossierPollInput = z.infer<typeof zFinanceClosingDossierPollInput>;

export const zFinanceClosingDossierPollOut = zFinanceClosingDossierRenderPdfOut;
export type FinanceClosingDossierPollOut = FinanceClosingDossierRenderPdfOut;
