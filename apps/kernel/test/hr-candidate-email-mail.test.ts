// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Stage 12C (#6672 S12-3) candidate recruiting email templates & Email E1-E4 registration.
import { describe, expect, it } from 'vitest';
import { zHrCandidateEmailDraftReadAsk, type HrCandidateEmailDraftReadAsk } from '@ludy/kernel-contract';
import type { Actor, Runtime } from '@ludy/kernel-runtime';
import {
  HR_CANDIDATE_EMAIL_TEMPLATE,
  extractVerifiedBookingPath,
  renderCandidateRecruitingMail,
  resolveCandidateEmailPublicLink,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { generateCandidateEmailDraft, hrCandidateEmailAi } from '../src/hr-candidate-email-ai.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';

describe('HR Stage 12C candidate recruiting email template (#6672)', () => {
  const VALID_TOKEN = 'token0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ-';
  const VALID_BOOKING_PATH = `/-/interview#${VALID_TOKEN}`;
  const basePayload = {
    orgSlug: 'cong-ty-thu-nghiem',
    orgName: 'Công ty TNHH Thử Nghiệm',
    candidateId: '00000000-0000-7000-8000-000000000901',
    deliveryId: '00000000-0000-7000-8000-000000000902',
    templateKind: 'interview_invite' as const,
    subject: 'Thư mời phỏng vấn vị trí Kỹ sư Backend',
    body: 'Chào Nguyễn Minh Anh,\n\nMời bạn chọn khung giờ phỏng vấn tại:\n{{booking_link}}',
    bookingPath: VALID_BOOKING_PATH,
    lang: 'vi' as const,
  };

  it('registers hr.candidate_email template in MAIL_TEMPLATES', () => {
    expect(MAIL_TEMPLATES[HR_CANDIDATE_EMAIL_TEMPLATE]).toBeDefined();
  });

  it('renders booking link, escapes HTML, strips em/en dashes, and rejects unknown fields via strict schema', () => {
    const rendered = renderCandidateRecruitingMail(basePayload, {
      publicUrl: 'https://app.ludy.vn/',
      brand: 'Ludy',
    });

    expect(rendered.subject).toBe('Thư mời phỏng vấn vị trí Kỹ sư Backend');
    expect(rendered.text).toContain(`https://app.ludy.vn${VALID_BOOKING_PATH}`);
    expect(rendered.html).toContain(`href="https://app.ludy.vn${VALID_BOOKING_PATH}"`);
    expect(`${rendered.subject}\n${rendered.text}\n${rendered.html}`).not.toMatch(/[\u2013\u2014]/u);

    const escaped = renderCandidateRecruitingMail(
      {
        ...basePayload,
        orgName: 'Acme <Script> & Co',
        templateKind: 'rejection_thankyou',
        bookingPath: '/careers/cong-ty-thu-nghiem',
        body: 'Hello <candidate> & team',
        lang: 'en',
      },
      { publicUrl: 'https://app.ludy.vn', brand: 'Ludy' },
    );
    expect(escaped.html).toContain('Acme &lt;Script&gt; &amp; Co');
    expect(escaped.html).toContain('Hello &lt;candidate&gt; &amp; team');
    expect(escaped.html).not.toContain('<Script>');

    expect(() =>
      renderCandidateRecruitingMail(
        {
          ...basePayload,
          extraTokenSecret: 'should-reject',
        },
        { publicUrl: 'https://app.ludy.vn', brand: 'Ludy' },
      ),
    ).toThrow();
  });

  it('validates verified interview booking URLs strictly without inventing tokens', () => {
    expect(
      extractVerifiedBookingPath(`https://app.ludy.vn${VALID_BOOKING_PATH}`),
    ).toBe(VALID_BOOKING_PATH);
    expect(extractVerifiedBookingPath(VALID_BOOKING_PATH)).toBe(VALID_BOOKING_PATH);
    expect(extractVerifiedBookingPath('/-/interview#0123456789abcdef0123456789abcdef')).toBeNull();
    expect(extractVerifiedBookingPath('/-/interview#not-hex-token')).toBeNull();
    expect(extractVerifiedBookingPath('javascript:alert(1)')).toBeNull();
    expect(resolveCandidateEmailPublicLink('https://app.ludy.vn/x', '/careers/acme')).toBe(
      'https://app.ludy.vn/careers/acme',
    );
    expect(() => resolveCandidateEmailPublicLink('https://app.ludy.vn', '/evil/path')).toThrow(
      'INVALID_BOOKING_PATH',
    );
  });

  it('strips withAi before calling ports.read so zHrCandidateEmailDraftReadAsk strictObject validation succeeds', async () => {
    const capturedReads: HrCandidateEmailDraftReadAsk[] = [];
    const actor: Extract<Actor, { type: 'user' }> = {
      type: 'user',
      userId: '00000000-0000-7000-8000-000000000910',
      aal: 'aal1',
    };
    const fakeRuntime = {} as Pick<Runtime, 'query' | 'execute'>;
    const candidateId = '00000000-0000-7000-8000-000000000911';

    const result = await generateCandidateEmailDraft(
      hrCandidateEmailAi(null, new DraftBudget()),
      {
        read: async (readInput) => {
          capturedReads.push(readInput);
          const parsed = zHrCandidateEmailDraftReadAsk.parse(readInput);
          return {
            candidateId: parsed.candidateId,
            candidateName: 'Lê Hoàng Tuyển Dụng',
            openingTitle: 'Chuyên viên Kinh doanh B2B',
            companyName: 'Công ty Kiểm Định Nhân Sự 14',
            orgSlug: 'kiem-dinh-14',
            templateKind: parsed.templateKind,
            includeBookingLink: parsed.includeBookingLink,
            verifiedBookingPath: null,
            careersPath: null,
            forbiddenNames: ['Lê Hoàng Tuyển Dụng'],
            aiStopped: false,
            aiBudgetSpent: false,
          };
        },
        isAiStopped: async () => false,
        record: async () => ({}),
      },
      fakeRuntime,
      '00000000-0000-7000-8000-000000000912',
      actor,
      {
        candidateId,
        templateKind: 'interview_invite',
        includeBookingLink: false,
        lang: 'vi',
        withAi: true,
      },
    );

    expect(capturedReads).toHaveLength(1);
    expect('withAi' in capturedReads[0]!).toBe(false);
    expect(capturedReads[0]).toEqual({
      candidateId,
      templateKind: 'interview_invite',
      includeBookingLink: false,
      lang: 'vi',
    });
    expect(result.ai).toEqual({ ok: false, reason: 'off' });
    expect(result.autoRejected).toBe(false);
    expect(result.autoSent).toBe(false);
    expect(result.humanApprovalRequired).toBe(true);
  });
});
