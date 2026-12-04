// SPDX-License-Identifier: AGPL-3.0-only
// MailTemplate adapter for Projects Client Portal 6-digit email OTP verification (#5894, parent #2603, ADR-0034, ADR-0062).
// Mints the 6-digit code inside `projects.portal.otp_mail_data` at send time encrypted under an ephemeral worker-RAM key
// so plaintext OTPs never sit in mail_message.payload or cross Runtime command outputs.
import { zPortalOtpMailPayload } from '@ludy/kernel-contract';
import {
  generateEphemeralOtpWrapKey,
  openEphemeralOtpCode,
  renderPortalOtpMail,
} from '@ludy/mod-projects';
import type { MailTemplate } from './mail-queue.ts';

export const portalOtpMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.subject) return null;
    const parsed = zPortalOtpMailPayload.parse(input.payload);
    const wrapKey = generateEphemeralOtpWrapKey();
    const data = await input.execute<{ sealedCode: string; portalLabel: string; expiresAt: string } | null>(
      'projects.portal.otp_mail_data',
      { otpId: parsed.otpId, wrapKey },
    );
    if (!data) return null;
    const code = openEphemeralOtpCode(data.sealedCode, wrapKey, `${parsed.portalLinkId}:${parsed.otpId}`);
    const rendered = renderPortalOtpMail(parsed, {
      brand: input.brand,
      code,
    });
    return { subject: input.subject, ...rendered };
  },
};
