// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for 1-click template cloning and variant building (eSign Slice 85, #8635).
import { signTemplateChangeQueryKeys } from './sign-template-tidy.ts';

export const DUPLICATE_TEMPLATE_TITLE_MAX = 300;
export const DUPLICATE_TEMPLATE_DESCRIPTION_MAX = 2000;

export type DuplicateTemplateErrorKind =
  | 'forbidden'
  | 'notFound'
  | 'limit'
  | 'inspectFailed'
  | 'other';

export type DuplicateTemplateFilterTab = 'all' | 'active' | 'draft' | 'archived';

function errorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && code !== 'FORBIDDEN' && code !== 'BAD_REQUEST' && code !== 'NOT_FOUND') {
    return code;
  }
  const data = (error as { data?: { code?: unknown } }).data;
  if (typeof data?.code === 'string') return data.code;
  return typeof code === 'string' ? code : null;
}

/** Classifies a template duplication failure into localized UI error buckets. */
export function classifyDuplicateTemplateError(error: unknown): DuplicateTemplateErrorKind {
  const code = errorCodeOf(error);
  const status =
    error && typeof error === 'object' && typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : null;
  if (code === 'SIGN_INSPECT_FAILED') return 'inspectFailed';
  if (code && /LIMIT/u.test(code)) return 'limit';
  if (status === 413) return 'limit';
  if (status === 404 || code === 'SIGN_TEMPLATE_NOT_FOUND' || code === 'NOT_FOUND') return 'notFound';
  if (status === 403 || code === 'SIGN_FORBIDDEN' || code === 'FORBIDDEN') return 'forbidden';
  return 'other';
}

/** Whether the current member can duplicate a template (writers only; hidden for viewers). */
export function isDuplicateTemplateEligible(input: { canWrite: boolean }): boolean {
  return Boolean(input.canWrite);
}

/** Caps a code-point string safely without splitting UTF-16 surrogate pairs. */
function sliceSafeUtf16(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let cut = value.slice(0, maxChars);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return cut.trimEnd();
}

/**
 * Builds `<sourceTitle> (<suffix>)` within the 300-character server limit, keeping the
 * variant suffix intact even when the source title is already near 300 characters.
 */
export function buildDefaultDuplicateTemplateTitle(sourceTitle: string, copySuffix: string): string {
  const cleanSuffix = copySuffix.trim() || 'copy';
  const suffixToken = ` (${cleanSuffix})`;
  const base = sourceTitle.trim() || cleanSuffix;
  if (base.length + suffixToken.length <= DUPLICATE_TEMPLATE_TITLE_MAX) {
    return `${base}${suffixToken}`;
  }
  const maxBase = Math.max(1, DUPLICATE_TEMPLATE_TITLE_MAX - suffixToken.length);
  return `${sliceSafeUtf16(base, maxBase)}${suffixToken}`;
}

/** Normalizes and caps a person-edited variant title or optional description before submission. */
export function normalizeDuplicateTemplateText(value: string, maxChars: number): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return sliceSafeUtf16(trimmed, maxChars);
}

/** Counts fields carrying conditional visibility or Decimal formula expressions. */
export function countTemplateLogicFields(
  fields: ReadonlyArray<{
    fieldType: string;
    condition?: unknown;
    formula?: unknown;
  }>,
): number {
  let count = 0;
  for (const field of fields) {
    if (
      field.fieldType === 'formula' ||
      (field.condition !== null && field.condition !== undefined) ||
      (field.formula !== null && field.formula !== undefined)
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Keeps the newly cloned variant visible in the template list: if the active filter tab excludes
 * the cloned status (for instance `draft` when the clone is `active`, or `archived`), switch to `all`.
 */
export function nextFiltersAfterTemplateDuplicate(
  currentTab: DuplicateTemplateFilterTab,
  createdStatus: 'draft' | 'active' | 'archived',
): {
  tab: DuplicateTemplateFilterTab;
  searchQuery: string;
} {
  return {
    tab: currentTab !== 'all' && currentTab !== createdStatus ? 'all' : currentTab,
    searchQuery: '',
  };
}

/**
 * Query keys invalidated after creating or updating a cloned template variant:
 * invalidates the top-level `['sign', 'templates']` prefix as well as explicit list,
 * `['sign', 'templates', 'tidy']`, and detail keys.
 */
export function duplicateTemplateInvalidateQueryKeys(templateId?: string): ReadonlyArray<readonly string[]> {
  return [['sign', 'templates'], ...signTemplateChangeQueryKeys(templateId)];
}
