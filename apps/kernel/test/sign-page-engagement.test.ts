// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 37C Slice 105 (#11285): deterministic AI-off Vy follow-up draft tailored to top-read page,
// plus schema validation for public page engagement payloads.
import { describe, expect, it } from 'vitest';
import { buildDeterministicSignInviteDraft, signInviteDraftPrompt } from '@ludy/agent';
import { zSignInviteDraftInput, zSignPublicPageEngagementInput } from '@ludy/kernel-contract';

describe('Wave 37C page engagement contract & AI-off Vy follow-up draft (#11285)', () => {
  it('validates public engagement input and rejects non-integer or malformed token payloads', () => {
    const token = 'a'.repeat(48);
    expect(zSignPublicPageEngagementInput.safeParse({ token, pageNumber: 3, dwellMs: 4500 }).success).toBe(true);
    expect(zSignPublicPageEngagementInput.safeParse({ token: 'short', pageNumber: 1, dwellMs: 500 }).success).toBe(false);
    expect(zSignPublicPageEngagementInput.safeParse({ token, pageNumber: 1.5, dwellMs: 500 }).success).toBe(false);
    expect(zSignPublicPageEngagementInput.safeParse({ token, pageNumber: 1, dwellMs: 500, extra: 1 }).success).toBe(false);
  });

  it('tailors deterministic Vietnamese and English reminder drafts to focusPageNumber with zero em dashes', () => {
    const viDraft = buildDeterministicSignInviteDraft({
      orgName: 'Cong ty ABC',
      docTitle: 'Hop dong dich vu 2027',
      recipientRoleLabel: 'Ben B',
      recipientName: 'Anh Minh',
      tone: 'friendly',
      language: 'vi',
      isReminder: true,
      focusPageNumber: 4,
      focusPageDwellMs: 92_000,
    });
    expect(viDraft.message).toContain('trang 4');
    expect(viDraft.message).not.toMatch(/[\u2013\u2014]/);

    const enDraft = buildDeterministicSignInviteDraft({
      orgName: 'Acme VN',
      docTitle: 'Master Service Agreement',
      recipientRoleLabel: 'Client',
      recipientName: 'Alex',
      tone: 'formal',
      language: 'en',
      isReminder: true,
      focusPageNumber: 7,
      focusPageDwellMs: 45_000,
    });
    expect(enDraft.message).toContain('page 7');
    expect(enDraft.message).not.toMatch(/[\u2013\u2014]/);
  });

  it('passes only numeric page metadata in the Vy prompt and accepts focusPageNumber in zSignInviteDraftInput', () => {
    const parsed = zSignInviteDraftInput.safeParse({
      docTitle: 'Hop dong thue',
      tone: 'friendly',
      language: 'vi',
      isReminder: true,
      focusPageNumber: 3,
      focusPageDwellMs: 18_500,
    });
    expect(parsed.success).toBe(true);

    const prompt = signInviteDraftPrompt({
      orgName: 'Cong ty ABC',
      docTitle: 'Hop dong thue',
      recipientRoleLabel: 'Ben thue',
      tone: 'friendly',
      language: 'vi',
      isReminder: true,
      focusPageNumber: 3,
      focusPageDwellMs: 18_500,
    });
    expect(prompt).toContain('page 3 (~19s)');
  });
});
