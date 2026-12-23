// SPDX-License-Identifier: AGPL-3.0-only
// Contact import (#2229, docs/plan/crm.md step K5): a person reads a CSV of contacts and companies in the browser, maps its
// columns, and posts the rows. The server stages them with how each one was classified, the person looks at the preview,
// and only then commits, which creates the new parties. Nothing is written to `party` before the commit.
import { z } from 'zod';
import {
  CRM_CUSTOM_FIELD_MAX_ACTIVE,
  CRM_CUSTOM_FIELD_TEXT_MAX,
  zCrmCustomFieldImportCells,
  zCrmCustomFieldRejectedCell,
  type CrmCustomFieldRejectedCell,
} from './crm-custom-fields.ts';
import { zId } from './schemas.ts';

export const IMPORT_MAX_ROWS = 2000;
export const IMPORT_PREVIEW_PAGE = 100;
export const IMPORT_TAX_LOOKUP_MAX_ROWS = 50;
// A staged batch older than this is refused and its rows are deleted: they carry personal data.
export const IMPORT_STAGED_DAYS = 7;

export const IMPORT_TAX_LOOKUP_STATUSES = ['suggested', 'not_found', 'not_looked_up', 'no_fill'] as const;
export type ImportTaxLookupStatus = (typeof IMPORT_TAX_LOOKUP_STATUSES)[number];
export const IMPORT_TAX_LOOKUP_STOP_REASONS = ['batch_limit', 'rate_limit', 'unavailable'] as const;
export type ImportTaxLookupStopReason = (typeof IMPORT_TAX_LOOKUP_STOP_REASONS)[number];

export const IMPORT_OUTCOMES = ['new', 'duplicate', 'conflict', 'invalid'] as const;
export type ImportOutcome = (typeof IMPORT_OUTCOMES)[number];
export const IMPORT_ON_DUPLICATE = ['skip', 'fill_empty'] as const;
export type ImportOnDuplicate = (typeof IMPORT_ON_DUPLICATE)[number];
export const IMPORT_STATUSES = ['staged', 'committed', 'cancelled', 'expired'] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];
// What the company cell of a person's row came to (#2438): matched an existing company, names one the org does not have (made on
// commit only when the person says so), names a company that is a row of the same file (made with it), names a tax code no company has, names two
// companies alike, or there is nothing to use.
export const IMPORT_COMPANY_STATES = ['none', 'matched', 'new', 'in_file', 'unknown_tax_code', 'ambiguous'] as const;
export type ImportCompanyState = (typeof IMPORT_COMPANY_STATES)[number];

// Why a row is not a new party: a code, never a value from the file.
export const IMPORT_REASONS = [
  'INVALID_NAME',
  'INVALID_TAX_CODE',
  'INVALID_EMAIL',
  'INVALID_PHONE',
  'INVALID_ADDRESS',
  'DUPLICATE_TAX_CODE',
  'DUPLICATE_EMAIL',
  'DUPLICATE_PHONE',
  'DUPLICATE_IN_FILE',
  'CONFLICT_PARTIES',
] as const;
export type ImportReason = (typeof IMPORT_REASONS)[number];

// A row as the file had it, after the person mapped its columns: text, or empty. `kind` is the file's own word for a
// person or a company when it has one; the server decides the rest.
const zCell = (max: number) => z.string().max(max).nullable();
export const zImportRowInput = z.strictObject({
  kind: z.string().max(100).nullable(),
  name: z.string().max(1000),
  taxCode: zCell(100),
  email: zCell(1000),
  phone: zCell(200),
  address: zCell(2000),
  // The company the person works at, as the file wrote it: a name, or the company's tax code (#2438).
  company: zCell(1000).optional(),
});
export type ImportRowInput = z.infer<typeof zImportRowInput>;

export const zImportStage = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  rows: z.array(zImportRowInput).min(1).max(IMPORT_MAX_ROWS),
});
export type ImportStage = z.infer<typeof zImportStage>;

// Chunked staging of custom field cells onto already-staged import rows (#12122): columnar `fieldIds` + positional
// `values` keeps 2000-row x 25-field imports well under the 1 MiB /api/rpc body cap.
export const zImportStageCustomFields = z.strictObject({
  batchId: zId,
  fieldIds: z
    .array(zId)
    .min(1)
    .max(CRM_CUSTOM_FIELD_MAX_ACTIVE)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'Duplicate fieldId in staged custom fields' }),
  rows: z
    .array(
      z.strictObject({
        rowNo: z.number().int().min(1).max(IMPORT_MAX_ROWS),
        values: z
          .array(
            z
              .string()
              .max(CRM_CUSTOM_FIELD_TEXT_MAX)
              .refine((v) => !v.includes('\u0000'), 'NUL character')
              .nullable(),
          )
          .min(1)
          .max(CRM_CUSTOM_FIELD_MAX_ACTIVE),
      }),
    )
    .min(1)
    .max(IMPORT_MAX_ROWS)
    .refine((rows) => new Set(rows.map((r) => r.rowNo)).size === rows.length, { message: 'Duplicate rowNo in staged custom fields' }),
});
export type ImportStageCustomFields = z.infer<typeof zImportStageCustomFields>;

export interface ImportStageCustomFieldsResult {
  batchId: string;
  stagedRows: number;
}
export const zImportStageCustomFieldsResult = z.object({
  batchId: zId,
  stagedRows: z.number().int().min(0),
});

export const zImportRef = z.strictObject({ batchId: zId });
// createCompanies: make the companies the file names that the org does not have (the preview counts them); without it those people are imported with no company.
export const zImportCommit = z.strictObject({
  batchId: zId,
  onDuplicate: z.enum(IMPORT_ON_DUPLICATE),
  createCompanies: z.boolean().default(false),
  customFields: z
    .array(
      z.strictObject({
        rowNo: z.number().int().min(1).max(IMPORT_MAX_ROWS),
        values: zCrmCustomFieldImportCells,
      }),
    )
    .max(IMPORT_MAX_ROWS)
    .optional(),
});
export const zImportPreviewQuery = z.strictObject({
  batchId: zId,
  outcome: z.enum(IMPORT_OUTCOMES).optional(),
  // The last row number of the page before; rows come in file order.
  after: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(IMPORT_PREVIEW_PAGE).optional(),
});

export interface ImportBatch {
  id: string;
  // Cleared to null once the batch is committed, cancelled, expired, or erased (#2256).
  filename: string | null;
  status: ImportStatus;
  onDuplicate: ImportOnDuplicate;
  totalRows: number;
  newRows: number;
  duplicateRows: number;
  conflictRows: number;
  invalidRows: number;
  createdRows: number;
  updatedRows: number;
  // The companies the new rows name that the org does not have yet (a commit with createCompanies makes them), and what the commit did.
  newCompanies: number;
  createdCompanies: number;
  linkedRows: number;
  createdAt: string;
  decidedAt: string | null;
}

export interface ImportPreviewRow {
  rowNo: number;
  kind: 'organization' | 'person';
  name: string;
  taxCode: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  outcome: ImportOutcome;
  reason: ImportReason | null;
  // The existing party a duplicate matched.
  match: { partyId: string; name: string } | null;
  // The company cell of a person's row (null for a company's row or an empty cell) and what it came to.
  company: { name: string; state: ImportCompanyState; match: { partyId: string; name: string } | null } | null;
}

export interface ImportPreview {
  batch: ImportBatch;
  rows: ImportPreviewRow[];
  more: boolean;
}

// What a commit did, and the rows it did not import with the code of why (the browser still holds the file, so it can
// offer them again).
export interface ImportCommitted {
  batch: ImportBatch;
  skipped: { rowNo: number; reason: ImportReason }[];
  customFieldRejects?: CrmCustomFieldRejectedCell[] | undefined;
}

const zIso = z.string();
export const zImportBatch = z.object({
  id: zId,
  filename: z.string().nullable(),
  status: z.enum(IMPORT_STATUSES),
  onDuplicate: z.enum(IMPORT_ON_DUPLICATE),
  totalRows: z.number().int(),
  newRows: z.number().int(),
  duplicateRows: z.number().int(),
  conflictRows: z.number().int(),
  invalidRows: z.number().int(),
  createdRows: z.number().int(),
  updatedRows: z.number().int(),
  newCompanies: z.number().int(),
  createdCompanies: z.number().int(),
  linkedRows: z.number().int(),
  createdAt: zIso,
  decidedAt: zIso.nullable(),
});
export const zImportPreview = z.object({
  batch: zImportBatch,
  rows: z.array(
    z.object({
      rowNo: z.number().int(),
      kind: z.enum(['organization', 'person']),
      name: z.string(),
      taxCode: z.string().nullable(),
      email: z.string().nullable(),
      phone: z.string().nullable(),
      address: z.string().nullable(),
      outcome: z.enum(IMPORT_OUTCOMES),
      reason: z.enum(IMPORT_REASONS).nullable(),
      match: z.object({ partyId: zId, name: z.string() }).nullable(),
      company: z.object({ name: z.string(), state: z.enum(IMPORT_COMPANY_STATES), match: z.object({ partyId: zId, name: z.string() }).nullable() }).nullable(),
    }),
  ),
  more: z.boolean(),
});
export const zImportCommitted = z.object({
  batch: zImportBatch,
  skipped: z.array(z.object({ rowNo: z.number().int(), reason: z.enum(IMPORT_REASONS) })),
  customFieldRejects: z.array(zCrmCustomFieldRejectedCell).optional(),
});

export const zImportTaxLookupItem = z.object({
  rowNo: z.number().int().min(1),
  taxCode: z.string(),
  status: z.enum(IMPORT_TAX_LOOKUP_STATUSES),
  suggestedName: z.string().nullable(),
  suggestedAddress: z.string().nullable(),
  statusText: z.string().nullable(),
  cached: z.boolean(),
  household: z.boolean(),
});
export type ImportTaxLookupItem = z.infer<typeof zImportTaxLookupItem>;

export const zImportTaxLookupResult = z.object({
  expired: z.boolean(),
  items: z.array(zImportTaxLookupItem),
  lookedUpRows: z.number().int().min(0),
  providerCalls: z.number().int().min(0),
  stopReason: z.enum(IMPORT_TAX_LOOKUP_STOP_REASONS).nullable(),
  retryAfterSeconds: z.number().int().positive().optional(),
  quotaWarning: z.boolean().optional(),
});
export type ImportTaxLookupResult = z.infer<typeof zImportTaxLookupResult>;

export const zImportFillTaxSuggestionRow = z
  .strictObject({
    rowNo: z.number().int().min(1).max(IMPORT_MAX_ROWS),
    name: z.string().trim().min(1).max(300).nullable().optional(),
    address: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .refine((r) => Boolean(r.name) || Boolean(r.address), { message: 'Provide name or address to fill' });
export type ImportFillTaxSuggestionRow = z.infer<typeof zImportFillTaxSuggestionRow>;

export const zImportFillTaxSuggestions = z.strictObject({
  batchId: zId,
  rows: z
    .array(zImportFillTaxSuggestionRow)
    .min(1)
    .max(IMPORT_TAX_LOOKUP_MAX_ROWS)
    .refine((rows) => new Set(rows.map((r) => r.rowNo)).size === rows.length, { message: 'Duplicate rowNo in fill suggestions' }),
});
export type ImportFillTaxSuggestions = z.infer<typeof zImportFillTaxSuggestions>;

export interface ImportFillTaxSuggestionsResult {
  batch: ImportBatch;
  filledRows: number;
  filledName: number;
  filledAddress: number;
}

export const zImportFillTaxSuggestionsResult = z.object({
  batch: zImportBatch,
  filledRows: z.number().int().min(0),
  filledName: z.number().int().min(0),
  filledAddress: z.number().int().min(0),
});
