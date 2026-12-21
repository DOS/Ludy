// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 37C Slice 105 (#11285): deterministic AI-off Vy follow-up draft tailored to top-read page,
// output verification allowing only the provided focusPageNumber, and public engagement input validation.
import { describe, expect, it } from 'vitest';
import {
  buildDeterministicSignInviteDraft,
  checkSignInviteDraftOutput,
  signInviteDraftPrompt,
} from '@ludy/agent';
import { zSignInviteDraftInput, zSignPublicPageEngagementInput } from '@ludy/kernel-contract';

describe('Wave 37C page engagement contract & AI-off Vy follow-up draft (#11285)', () => {
  it('validates public engagement input (43-char signing token) and rejects malformed payloads', () => {
    const token = 'a'.repeat(43);
    expect(zSignPublicPageEngagementInput.safeParse({ token, pageNumber: 3, dwellMs: 4500 }).success).toBe(true);
    expect(zSignPublicPageEngagementInput.safeParse({ token: 'short', pageNumber: 1, dwellMs: 500 }).success).toBe(false);
    expect(zSignPublicPageEngagementInput.safeParse({ token, pageNumber: 1.5, dwellMs: 500 }).success).toBe(false);
    expect(zSignPublicPageEngagementInput.safeParse({ token, pageNumber: 1, dwellMs: 500, extra: 1 }).success).toBe(false);
  });

  it('tailors deterministic Vietnamese and English reminder drafts to focusPageNumber with zero em dashes', () => {
    const viDraft = buildDeterministicSignInviteDraft({
      orgName: 'Cong ty ABC',
      docTitle: 'Hop dong dich vu',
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

  it('allows focusPageNumber in checkSignInviteDraftOutput while still refusing invented numbers', () => {
    const request = {
      orgName: 'Cong ty ABC',
      docTitle: 'Hop dong thue',
      recipientRoleLabel: 'Ben thue',
      tone: 'friendly' as const,
      language: 'vi' as const,
      isReminder: true,
      focusPageNumber: 4,
      focusPageDwellMs: 18_500,
    };

    const parsed = zSignInviteDraftInput.safeParse({
      docTitle: request.docTitle,
      tone: request.tone,
      language: request.language,
      isReminder: request.isReminder,
      focusPageNumber: request.focusPageNumber,
      focusPageDwellMs: request.focusPageDwellMs,
    });
    expect(parsed.success).toBe(true);

    const prompt = signInviteDraftPrompt(request);
    expect(prompt).toContain('page 4 (~19s)');

    const accepted = checkSignInviteDraftOutput(request, {
      subject: 'Nhắc nhẹ ký tài liệu Hop dong thue',
      message: 'Chào bạn, nếu cần làm rõ điều khoản ở trang 4 của Hop dong thue, vui lòng phản hồi cho Cong ty ABC nhé.',
    });
    expect(accepted.kind).toBe('draft');

    const refused = checkSignInviteDraftOutput(request, {
      subject: 'Nhắc nhẹ ký tài liệu Hop dong thue',
      message: 'Chào bạn, vui lòng thanh toán thêm 50000000 trước khi ký trang 4 nhé.',
    });
    expect(refused.kind).toBe('none');
  });
});
