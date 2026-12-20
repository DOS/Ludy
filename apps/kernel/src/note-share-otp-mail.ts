// SPDX-License-Identifier: AGPL-3.0-only
// MailTemplate adapter for Public Read-Only Note Share Link 6-digit email OTP verification (#8344, Wave 17A Slice 2, ADR-0034, ADR-0062).
// Mints the 6-digit code inside `notes.share_link.otp_mail_data` at send time encrypted under an ephemeral worker-RAM key
// so plaintext OTPs never sit in mail_message.payload or cross Runtime command outputs.
import { zNotebookShareOtpMailPayload, zNoteShareOtpMailPayload } from '@ludy/kernel-contract';
import {
  generateNoteShareOtpWrapKey,
  openNoteShareOtpCode,
  renderNotebookShareOtpMail,
  renderNoteShareOtpMail,
} from '@ludy/mod-notes';
import type { MailTemplate } from './mail-queue.ts';

export const noteShareOtpMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.subject) return null;
    const parsed = zNoteShareOtpMailPayload.parse(input.payload);
    const wrapKey = generateNoteShareOtpWrapKey();
    const data = await input.execute<{ sealedCode: string; expiresAt: string } | null>(
      'notes.share_link.otp_mail_data',
      { otpId: parsed.otpId, wrapKey },
    );
    if (!data) return null;
    const code = openNoteShareOtpCode(data.sealedCode, wrapKey, `${parsed.shareLinkId}:${parsed.otpId}`);
    const rendered = renderNoteShareOtpMail(parsed, {
      brand: input.brand,
      code,
    });
    return { subject: input.subject, ...rendered };
  },
};

export const notebookShareOtpMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.subject) return null;
    const parsed = zNotebookShareOtpMailPayload.parse(input.payload);
    const wrapKey = generateNoteShareOtpWrapKey();
    const data = await input.execute<{ sealedCode: string; expiresAt: string } | null>(
      'notes.notebook_share_link.otp_mail_data',
      { otpId: parsed.otpId, wrapKey },
    );
    if (!data) return null;
    const code = openNoteShareOtpCode(data.sealedCode, wrapKey, `${parsed.shareLinkId}:${parsed.otpId}`);
    const rendered = renderNotebookShareOtpMail(parsed, {
      brand: input.brand,
      code,
    });
    return { subject: input.subject, ...rendered };
  },
};
