// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic missing-required-fields validator for the public signing ceremony (#8054, Slice 52).
// Works 100% offline with AI off and zero network calls.
import {
  SIGN_NUMERIC_VALUE_PATTERN,
  validateSignTextFieldValue,
  type EvaluateSignFieldLogicResult,
} from '@ludy/kernel-contract';
import type { PublicSignField, PublicSignFieldAttachment } from './sign-api.ts';
import { isChoiceFieldType, type SignFieldType } from './sign-fields.ts';

export interface CeremonyFieldAnswer {
  signaturePngDataUrl?: string;
  signatureKind?: 'drawn' | 'typed';
  signatureTypedText?: string;
  valueText?: string;
  valueChecked?: boolean;
  attachment?: PublicSignFieldAttachment | null;
}

export function isFieldFilled(
  field: PublicSignField,
  answer: CeremonyFieldAnswer | undefined,
  logicEval?: EvaluateSignFieldLogicResult,
): boolean {
  if (field.fieldType === 'formula') {
    if (logicEval?.formulaErrors[field.id]) return false;
    return logicEval?.computedFormulas[field.id] !== undefined || Boolean(field.valueText);
  }
  if (field.fieldType === 'pricing_table') {
    if (logicEval?.pricingTableErrors[field.id]) return false;
    if (logicEval?.computedPricingTables[field.id]) return true;
    const raw = answer?.valueText?.trim() ?? '';
    return raw.startsWith('{') && raw.includes('packageId');
  }
  if (field.fieldType === 'number') {
    const trimmed = answer?.valueText?.trim() ?? '';
    return trimmed.length > 0 && SIGN_NUMERIC_VALUE_PATTERN.test(trimmed);
  }
  if (
    field.fieldType === 'signature' ||
    field.fieldType === 'initials' ||
    field.fieldType === 'stamp' ||
    field.fieldType === 'image'
  ) {
    return Boolean(answer?.signaturePngDataUrl);
  }
  if (field.fieldType === 'checkbox') {
    return answer?.valueChecked === true;
  }
  if (field.fieldType === 'attachment') {
    return Boolean(answer?.attachment?.fileId || field.attachment?.fileId);
  }
  if (isChoiceFieldType(field.fieldType)) {
    const selected = answer?.valueText?.trim() ?? '';
    const choiceOptions = Array.isArray(field.options) ? field.options : [];
    return Boolean(selected && choiceOptions.includes(selected));
  }
  const trimmed = answer?.valueText?.trim() ?? '';
  if (trimmed.length === 0) return false;
  if (field.fieldType === 'text' && field.validation) {
    return validateSignTextFieldValue(trimmed, field.validation).ok;
  }
  return true;
}

export function isFieldComplete(
  field: PublicSignField,
  answer: CeremonyFieldAnswer | undefined,
  logicEval?: EvaluateSignFieldLogicResult,
): boolean {
  if (logicEval && logicEval.visibleByFieldId[field.id] === false) {
    return true;
  }
  if (field.fieldType === 'formula') {
    return !logicEval?.formulaErrors[field.id];
  }
  if (field.fieldType === 'text' && field.validation) {
    const trimmed = answer?.valueText?.trim() ?? '';
    if (trimmed.length > 0 && !validateSignTextFieldValue(trimmed, field.validation).ok) {
      return false;
    }
  }
  return !field.required || isFieldFilled(field, answer, logicEval);
}

export type MissingFieldReasonCode =
  | 'missing_signature'
  | 'missing_initials'
  | 'missing_stamp'
  | 'missing_image'
  | 'missing_text'
  | 'invalid_text'
  | 'invalid_number'
  | 'missing_checkbox'
  | 'missing_choice'
  | 'missing_attachment'
  | 'missing_pricing';

export interface MissingFieldItem {
  readonly fieldId: string;
  readonly fieldType: SignFieldType;
  readonly label: string;
  readonly documentId: string | null;
  readonly docKey: string;
  readonly docIndex: number;
  readonly pageNumber: number;
  readonly reasonCode: MissingFieldReasonCode;
}

export interface MissingFieldsPageGroup {
  readonly docKey: string;
  readonly docIndex: number;
  readonly pageNumber: number;
  readonly count: number;
  readonly firstFieldId: string;
}

export interface MissingFieldsSummary {
  readonly items: readonly MissingFieldItem[];
  readonly byPage: readonly MissingFieldsPageGroup[];
  readonly totalMissing: number;
}

export interface MissingFieldsDocumentMeta {
  readonly id: string | null;
  readonly docIndex: number;
}

function resolveMissingFieldReasonCode(
  field: PublicSignField,
  answer: CeremonyFieldAnswer | undefined,
): MissingFieldReasonCode {
  if (field.fieldType === 'signature') return 'missing_signature';
  if (field.fieldType === 'initials') return 'missing_initials';
  if (field.fieldType === 'stamp') return 'missing_stamp';
  if (field.fieldType === 'image') return 'missing_image';
  if (field.fieldType === 'checkbox') return 'missing_checkbox';
  if (isChoiceFieldType(field.fieldType)) return 'missing_choice';
  if (field.fieldType === 'attachment') return 'missing_attachment';
  if (field.fieldType === 'pricing_table') return 'missing_pricing';
  if (field.fieldType === 'formula') return 'invalid_number';
  if (field.fieldType === 'number') {
    const trimmed = answer?.valueText?.trim() ?? '';
    return trimmed.length > 0 ? 'invalid_number' : 'missing_text';
  }
  if (field.fieldType === 'text' && field.validation) {
    const trimmed = answer?.valueText?.trim() ?? '';
    if (trimmed.length > 0 && !validateSignTextFieldValue(trimmed, field.validation).ok) {
      return 'invalid_text';
    }
  }
  return 'missing_text';
}

export function buildMissingFieldsSummary(params: {
  visibleFields: readonly PublicSignField[];
  answers: Readonly<Record<string, CeremonyFieldAnswer>>;
  logicEval?: EvaluateSignFieldLogicResult | undefined;
  documents?: readonly MissingFieldsDocumentMeta[] | undefined;
  doc1Id?: string | null | undefined;
}): MissingFieldsSummary {
  const docIndexById = new Map<string | null, number>();
  if (params.documents) {
    for (const doc of params.documents) {
      docIndexById.set(doc.id ?? null, doc.docIndex);
    }
  }
  const fallbackDoc1Id = params.doc1Id ?? params.documents?.[0]?.id ?? null;

  const sortable: Array<{
    item: MissingFieldItem;
    yNorm: number;
    xNorm: number;
    orderIndex: number;
  }> = [];

  for (let i = 0; i < params.visibleFields.length; i += 1) {
    const field = params.visibleFields[i]!;
    const answer = params.answers[field.id];
    if (isFieldComplete(field, answer, params.logicEval)) {
      continue;
    }
    const resolvedDocId = field.documentId ?? fallbackDoc1Id ?? null;
    const docKey = resolvedDocId ?? 'doc-1';
    const docIndex = docIndexById.get(resolvedDocId) ?? 1;
    sortable.push({
      item: {
        fieldId: field.id,
        fieldType: field.fieldType,
        label: field.label?.trim() ?? '',
        documentId: resolvedDocId,
        docKey,
        docIndex,
        pageNumber: field.pageNumber,
        reasonCode: resolveMissingFieldReasonCode(field, answer),
      },
      yNorm: field.yNorm,
      xNorm: field.xNorm,
      orderIndex: i,
    });
  }

  sortable.sort((a, b) => {
    if (a.item.docIndex !== b.item.docIndex) return a.item.docIndex - b.item.docIndex;
    if (a.item.pageNumber !== b.item.pageNumber) return a.item.pageNumber - b.item.pageNumber;
    if (a.yNorm !== b.yNorm) return a.yNorm - b.yNorm;
    if (a.xNorm !== b.xNorm) return a.xNorm - b.xNorm;
    return a.orderIndex - b.orderIndex;
  });

  const items = sortable.map((entry) => entry.item);
  const byPageMap = new Map<string, { docKey: string; docIndex: number; pageNumber: number; count: number; firstFieldId: string }>();
  for (const item of items) {
    const groupKey = `${item.docKey}:${item.pageNumber}`;
    const existing = byPageMap.get(groupKey);
    if (existing) {
      existing.count += 1;
    } else {
      byPageMap.set(groupKey, {
        docKey: item.docKey,
        docIndex: item.docIndex,
        pageNumber: item.pageNumber,
        count: 1,
        firstFieldId: item.fieldId,
      });
    }
  }

  return {
    items,
    byPage: Array.from(byPageMap.values()),
    totalMissing: items.length,
  };
}

export function pickNextMissingField(
  items: readonly MissingFieldItem[],
  currentActiveFieldId: string | null | undefined,
): MissingFieldItem | null {
  if (items.length === 0) return null;
  if (!currentActiveFieldId) return items[0]!;
  const currentIdx = items.findIndex((item) => item.fieldId === currentActiveFieldId);
  if (currentIdx === -1) return items[0]!;
  return items[(currentIdx + 1) % items.length]!;
}
