// SPDX-License-Identifier: AGPL-3.0-only
// Finance domain entrypoint for the deterministic 3-tier confidence engine (#8837).
export {
  CONFIDENCE_REASON_CODES,
  CONFIDENCE_TIERS,
  HIGH_VALUE_THRESHOLD_VND,
  evaluateBankMatchConfidence,
  evaluateProposalConfidence,
  type BankMatchConfidenceInput,
  type BankMatchReasonLike,
  type ConfidenceEvaluation,
  type ConfidenceReasonCode,
  type ConfidenceTier,
  type ProposalConfidenceInput,
  type ProposalLineRuleSource,
  type RuleOverrideStats,
} from '@ludy/l10n-vn';
