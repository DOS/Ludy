// SPDX-License-Identifier: AGPL-3.0-only
// Effect-naming approval verbs (#8206): derives what clicking Approve does for a set of in-review variants,
// matching modules/social/src/posts.ts (social.variant.decide) and modules/social/src/variants.ts (approvedValues).

export interface ReviewVerbVariant {
  status: string;
  effectiveAt?: string | null | undefined;
  error?: { code?: string | null | undefined; action?: string | null | undefined } | null | undefined;
  review?:
    | {
        required: number;
        approvedBy: readonly string[];
        client: boolean;
        clientVerdict: 'approved' | 'changes_requested' | null;
      }
    | undefined;
}

export type ApproveVerb = 'ready' | 'schedule' | 'client' | 'step' | 'mixed';

function variantEffect(v: ReviewVerbVariant, archived: boolean, nowMs: number): Exclude<ApproveVerb, 'mixed'> {
  const review = v.review;
  if (review && review.approvedBy.length + 1 < review.required) return 'step';
  if (review && review.client && review.clientVerdict !== 'approved') return 'client';
  if (
    !archived &&
    v.error?.code === 'POLICY_RAISED' &&
    v.error.action === 'reschedule' &&
    v.effectiveAt != null &&
    Date.parse(v.effectiveAt) > nowMs
  ) {
    return 'schedule';
  }
  return 'ready';
}

export function approveVerbFor(
  variants: readonly ReviewVerbVariant[],
  options: { archived?: boolean; nowMs?: number } = {},
): ApproveVerb {
  const inReview = variants.filter((v) => v.status === 'in_review');
  if (inReview.length === 0) return 'ready';
  const archived = options.archived ?? false;
  const nowMs = options.nowMs ?? Date.now();
  const effects = new Set(inReview.map((v) => variantEffect(v, archived, nowMs)));
  if (effects.size === 1) return [...effects][0] as Exclude<ApproveVerb, 'mixed'>;
  return 'mixed';
}
