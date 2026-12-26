// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic required-field progress and jump-navigation helpers for public signing ceremonies (#12006).
// Works 100% offline with AI off and zero network calls.
import type {
  EvaluateSignFieldLogicResult,
  SignFieldValidation,
  SignPricingTableConfig,
} from '@ludy/kernel-contract';
import type { PublicSignField, PublicSignFieldAttachment } from '../../lib/sign-api.ts';
import {
  isFieldComplete,
  type CeremonyFieldAnswer,
  type MissingFieldsDocumentMeta,
} from '../../lib/sign-ceremony-validation.ts';
import type { SignFieldType } from '../../lib/sign-fields.ts';

export type PublicSignNavFieldType = SignFieldType | 'initial';

export interface PublicSignNavField {
  readonly id: string;
  readonly fieldType: PublicSignNavFieldType;
  readonly required: boolean;
  readonly pageNumber: number;
  readonly yNorm?: number | undefined;
  readonly xNorm?: number | undefined;
  readonly y?: number | undefined;
  readonly x?: number | undefined;
  readonly docIndex?: number | undefined;
  readonly documentId?: string | null | undefined;
  readonly label?: string | null | undefined;
  readonly options?: readonly string[] | SignPricingTableConfig | null | undefined;
  readonly validation?: SignFieldValidation | null | undefined;
  readonly attachment?: PublicSignFieldAttachment | null | undefined;
  readonly valueText?: string | null | undefined;
  readonly visible?: boolean | undefined;
}

export interface PublicSignFieldNavOptions {
  readonly logicEval?: EvaluateSignFieldLogicResult | undefined;
  readonly documents?: readonly MissingFieldsDocumentMeta[] | undefined;
  readonly doc1Id?: string | null | undefined;
}

export interface RequiredFieldProgress<TField extends PublicSignNavField = PublicSignNavField> {
  readonly total: number;
  readonly completed: number;
  readonly remaining: number;
  readonly percent: number;
  readonly isComplete: boolean;
  readonly orderedRequiredFields: readonly TField[];
  readonly incompleteFields: readonly TField[];
  readonly firstIncompleteField: TField | null;
}

function normalizeNavFieldType(fieldType: PublicSignNavFieldType): SignFieldType {
  return fieldType === 'initial' ? 'initials' : fieldType;
}

function resolveCoord(primary: number | undefined, fallback: number | undefined): number {
  if (typeof primary === 'number' && Number.isFinite(primary)) return primary;
  if (typeof fallback === 'number' && Number.isFinite(fallback)) return fallback;
  return 0;
}

function resolvePageNumber(pageNumber: number): number {
  return Number.isFinite(pageNumber) && pageNumber >= 1 ? pageNumber : 1;
}

function isNavFieldVisible(
  field: PublicSignNavField,
  logicEval?: EvaluateSignFieldLogicResult | undefined,
): boolean {
  if (field.visible === false) return false;
  if (logicEval && logicEval.visibleByFieldId[field.id] === false) return false;
  return true;
}

export function isNavFieldComplete(
  field: PublicSignNavField,
  answer: CeremonyFieldAnswer | undefined,
  logicEval?: EvaluateSignFieldLogicResult | undefined,
): boolean {
  if (!isNavFieldVisible(field, logicEval)) return true;
  const normalizedField: PublicSignField = {
    id: field.id,
    documentId: field.documentId ?? null,
    fieldType: normalizeNavFieldType(field.fieldType),
    pageNumber: resolvePageNumber(field.pageNumber),
    xNorm: resolveCoord(field.xNorm, field.x),
    yNorm: resolveCoord(field.yNorm, field.y),
    wNorm: 0.1,
    hNorm: 0.05,
    label: field.label ?? null,
    required: field.required,
    ...(field.options !== undefined ? { options: field.options } : {}),
    ...(field.validation !== undefined ? { validation: field.validation } : {}),
    ...(field.attachment !== undefined ? { attachment: field.attachment } : {}),
    ...(field.valueText !== undefined ? { valueText: field.valueText } : {}),
  };
  return isFieldComplete(normalizedField, answer, logicEval);
}

export function orderSignFieldsByPosition<TField extends PublicSignNavField>(
  fields: readonly TField[],
  options?: Pick<PublicSignFieldNavOptions, 'documents' | 'doc1Id'>,
): TField[] {
  const docIndexById = new Map<string | null, number>();
  if (options?.documents) {
    for (const doc of options.documents) {
      docIndexById.set(doc.id ?? null, doc.docIndex);
    }
  }
  const fallbackDoc1Id = options?.doc1Id ?? options?.documents?.[0]?.id ?? null;

  const entries = fields.map((field, orderIndex) => {
    const resolvedDocId = field.documentId ?? fallbackDoc1Id ?? null;
    const docIndex =
      typeof field.docIndex === 'number' && Number.isFinite(field.docIndex)
        ? field.docIndex
        : (docIndexById.get(resolvedDocId) ?? 1);
    return {
      field,
      docIndex,
      pageNumber: resolvePageNumber(field.pageNumber),
      y: resolveCoord(field.yNorm, field.y),
      x: resolveCoord(field.xNorm, field.x),
      orderIndex,
    };
  });

  entries.sort((a, b) => {
    if (a.docIndex !== b.docIndex) return a.docIndex - b.docIndex;
    if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber;
    if (a.y !== b.y) return a.y - b.y;
    if (a.x !== b.x) return a.x - b.x;
    return a.orderIndex - b.orderIndex;
  });

  return entries.map((entry) => entry.field);
}

export function getRequiredFieldProgress<TField extends PublicSignNavField>(
  fields: readonly TField[],
  answers: Readonly<Record<string, CeremonyFieldAnswer>>,
  options?: PublicSignFieldNavOptions,
): RequiredFieldProgress<TField> {
  const visibleRequired = fields.filter(
    (field) => field.required && isNavFieldVisible(field, options?.logicEval),
  );
  const orderedRequiredFields = orderSignFieldsByPosition(visibleRequired, options);
  const incompleteFields = orderedRequiredFields.filter(
    (field) => !isNavFieldComplete(field, answers[field.id], options?.logicEval),
  );
  const total = orderedRequiredFields.length;
  const remaining = incompleteFields.length;
  const completed = Math.max(0, total - remaining);
  const percent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 100;

  return {
    total,
    completed,
    remaining,
    percent,
    isComplete: remaining === 0,
    orderedRequiredFields,
    incompleteFields,
    firstIncompleteField: incompleteFields[0] ?? null,
  };
}

export function findNextIncompleteField<TField extends PublicSignNavField>(
  fields: readonly TField[],
  answers: Readonly<Record<string, CeremonyFieldAnswer>>,
  currentFieldId?: string | null,
  options?: PublicSignFieldNavOptions,
): TField | null {
  const progress = getRequiredFieldProgress(fields, answers, options);
  const { orderedRequiredFields, incompleteFields } = progress;
  if (incompleteFields.length === 0) return null;
  if (!currentFieldId) return incompleteFields[0]!;

  const currentIncompleteIdx = incompleteFields.findIndex((field) => field.id === currentFieldId);
  if (currentIncompleteIdx !== -1) {
    return incompleteFields[(currentIncompleteIdx + 1) % incompleteFields.length]!;
  }

  const currentOrderedIdx = orderedRequiredFields.findIndex((field) => field.id === currentFieldId);
  if (currentOrderedIdx !== -1) {
    const incompleteIds = new Set(incompleteFields.map((field) => field.id));
    for (let i = currentOrderedIdx + 1; i < orderedRequiredFields.length; i += 1) {
      const candidate = orderedRequiredFields[i]!;
      if (incompleteIds.has(candidate.id)) {
        return candidate;
      }
    }
  }

  return incompleteFields[0]!;
}

export function isAltNShortcut(event: {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly key: string;
  readonly code?: string | undefined;
}): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey) return false;
  return event.code === 'KeyN' || event.key.toLowerCase() === 'n';
}
