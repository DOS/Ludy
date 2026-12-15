// SPDX-License-Identifier: AGPL-3.0-only
// Finance domain entrypoint for the deterministic 3-tier confidence engine (#8837, #8838).
export {
  CONFIDENCE_REASON_CODES,
  CONFIDENCE_TIERS,
  HIGH_VALUE_THRESHOLD_VND,
  evaluateBankAccountSuggestionConfidence,
  evaluateBankMatchConfidence,
  evaluateProposalConfidence,
  type ProposalConfidenceInput,
} from '@ludy/l10n-vn';
