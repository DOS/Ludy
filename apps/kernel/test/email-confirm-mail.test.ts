// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for emailConfirmMailTemplate split-origin URL selection (#6326).
import { describe, expect, it } from 'vitest';
import { sealEphemeralOptInToken } from '@ludy/mod-email';
import { EMAIL_SIGNUP_CONFIRM_TEMPLATE, emailConfirmMailTemplate } from '../src/email-confirm-mail.ts';
import type { MailTemplateInput } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';

const CONTACT_POINT_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789abc';
const TOPIC_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789abd';
const RAW_TOKEN = 'split-origin-confirm-token-0123456789abcdef';

function makeInput(over: Partial<MailTemplateInput> = {}): MailTemplateInput {
  return {
    messageId: '0198f3a2-7b1c-7d2e-8f3a-123456789abe',
    subject: '[Công ty Thử] Xác nhận đăng ký nhận email: Bản tin',
    payload: {
      contactPointId: CONTACT_POINT_ID,
      topicId: TOPIC_ID,
      orgName: 'Công ty Thử',
      topicName: 'Bản tin',
      preferenceText: 'Nhận tin hàng tháng',
      source: 'import:system',
      consentTextVersion: 'v1',
    },
    publicUrl: 'https://app.ludy-test.example',
    inboundAddress: null,
    brand: 'Ludy',
    execute: (async (_command: string, input: unknown) => {
      const { contactPointId, topicId, wrapKey } = input as { contactPointId: string; topicId: string; wrapKey: string };
      return {
        sealedToken: sealEphemeralOptInToken(RAW_TOKEN, wrapKey, `email.opt_in_token:${contactPointId}:${topicId}`),
      };
    }) as MailTemplateInput['execute'],
    ...over,
  };
}

describe('emailConfirmMailTemplate (#6326)', () => {
  it('is registered on MAIL_TEMPLATES', () => {
    expect(MAIL_TEMPLATES[EMAIL_SIGNUP_CONFIRM_TEMPLATE]).toBe(emailConfirmMailTemplate);
  });

  it('prefers apiPublicUrl over publicUrl when building /-/f/confirm/:token links', async () => {
    const rendered = await emailConfirmMailTemplate.render(
      makeInput({
        publicUrl: 'https://app.ludy-test.example',
        apiPublicUrl: 'https://api.ludy-test.example',
      }),
    );
    expect(rendered).not.toBeNull();
    const expectedUrl = `https://api.ludy-test.example/-/f/confirm/${encodeURIComponent(RAW_TOKEN)}`;
    expect(rendered?.text).toContain(expectedUrl);
    expect(rendered?.html).toContain(expectedUrl);
    expect(rendered?.text).not.toContain('https://app.ludy-test.example');
    expect(rendered?.html).not.toContain('https://app.ludy-test.example');
  });

  it('falls back to publicUrl when apiPublicUrl is omitted', async () => {
    const rendered = await emailConfirmMailTemplate.render(
      makeInput({
        publicUrl: 'https://single.ludy-test.example',
      }),
    );
    expect(rendered).not.toBeNull();
    const expectedUrl = `https://single.ludy-test.example/-/f/confirm/${encodeURIComponent(RAW_TOKEN)}`;
    expect(rendered?.text).toContain(expectedUrl);
    expect(rendered?.html).toContain(expectedUrl);
  });
});
