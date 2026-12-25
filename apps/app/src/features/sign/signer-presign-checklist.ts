// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic pre-sign checklist & mobile readability zoom state helper for external signing ceremonies (#12782).
// Works 100% offline with AI off, zero network calls, and zero internal org PII.
import type { EvaluateSignFieldLogicResult } from '@ludy/kernel-contract';
import type {
  CeremonyFieldAnswer,
  MissingFieldsDocumentMeta,
} from '../../lib/sign-ceremony-validation.ts';
import {
  findNextIncompleteField,
  getRequiredFieldProgress,
  type PublicSignNavField,
} from './public-sign-field-nav.ts';

export const SIGNER_READABILITY_SCALES = [100, 125] as const;

export type SignerReadabilityScale = (typeof SIGNER_READABILITY_SCALES)[number];

export interface SignerPreSignChecklistState<TField extends PublicSignNavField = PublicSignNavField> {
  readonly totalRequired: number;
  readonly completedRequired: number;
  readonly remainingRequired: number;
  readonly percentComplete: number;
  readonly allRequiredCompleted: boolean;
  readonly hasRequiredFields: boolean;
  readonly nextField: TField | null;
  readonly nextFieldPageNumber: number | null;
  readonly nextFieldLabel: string | null;
  readonly readabilityScale: SignerReadabilityScale;
  readonly isZoomed: boolean;
  readonly canJumpToNext: boolean;
}

export interface BuildSignerPreSignChecklistInput<TField extends PublicSignNavField = PublicSignNavField> {
  readonly fields: readonly TField[];
  readonly answers: Readonly<Record<string, CeremonyFieldAnswer>>;
  readonly currentFieldId?: string | null | undefined;
  readonly readabilityScale?: SignerReadabilityScale | undefined;
  readonly isApproverCeremony?: boolean | undefined;
  readonly logicEval?: EvaluateSignFieldLogicResult | undefined;
  readonly documents?: readonly MissingFieldsDocumentMeta[] | undefined;
  readonly doc1Id?: string | null | undefined;
}

export function normalizeReadabilityScale(value: unknown): SignerReadabilityScale {
  if (value === 125 || value === '125') return 125;
  return 100;
}

export function toggleReadabilityScale(current: SignerReadabilityScale): SignerReadabilityScale {
  return current === 125 ? 100 : 125;
}

export function getReadabilityScaleClassName(scale: SignerReadabilityScale): string {
  if (scale === 125) {
    return '[&_.text-xs]:text-sm [&_.text-sm]:text-base [&_.text-base]:text-lg';
  }
  return '';
}

export function buildSignerPreSignChecklistState<TField extends PublicSignNavField>(
  input: BuildSignerPreSignChecklistInput<TField>,
): SignerPreSignChecklistState<TField> {
  const navOptions = {
    logicEval: input.logicEval,
    documents: input.documents,
    doc1Id: input.doc1Id,
  };
  const progress = getRequiredFieldProgress(input.fields, input.answers, navOptions);
  const nextField =
    findNextIncompleteField(input.fields, input.answers, input.currentFieldId ?? null, navOptions) ??
    progress.firstIncompleteField;
  const readabilityScale = normalizeReadabilityScale(input.readabilityScale);
  const trimmedLabel = nextField?.label?.trim() || null;

  return {
    totalRequired: progress.total,
    completedRequired: progress.completed,
    remainingRequired: progress.remaining,
    percentComplete: progress.percent,
    allRequiredCompleted: progress.isComplete,
    hasRequiredFields: progress.total > 0,
    nextField,
    nextFieldPageNumber: nextField?.pageNumber ?? null,
    nextFieldLabel: trimmedLabel,
    readabilityScale,
    isZoomed: readabilityScale === 125,
    canJumpToNext: !input.isApproverCeremony && progress.remaining > 0 && nextField !== null,
  };
}
