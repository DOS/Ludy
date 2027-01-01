// SPDX-License-Identifier: AGPL-3.0-only
// Shared non-admin redaction helpers for Vy -> Ly draft proposals (kind finance.vy_ly_action_draft, #14310).
import type { MemberRole } from '@ludy/db';
import { VY_LY_DRAFT_PROPOSAL_KIND } from '@ludy/kernel-contract';

export const VY_LY_DRAFT_REDACTED_TITLE = 'Vy -> Ly: Bản nháp rà soát (chỉ chủ sở hữu hoặc quản trị viên)';

export function isVyLyDraftAdmin(role: MemberRole | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function isRedactedVyLyDraft(kind: string, role: MemberRole | null | undefined): boolean {
  return kind === VY_LY_DRAFT_PROPOSAL_KIND && !isVyLyDraftAdmin(role);
}

export function vyLyDraftTitleForRole(kind: string, title: string, role: MemberRole | null | undefined): string {
  return isRedactedVyLyDraft(kind, role) ? VY_LY_DRAFT_REDACTED_TITLE : title;
}
