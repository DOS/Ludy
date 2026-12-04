// SPDX-License-Identifier: AGPL-3.0-only
// Worker MailTemplate adapter for Email double opt-in confirmation (#542, ADR-0034).
// Mints and hashes a fresh confirmation token via email.opt_in_token.issue using an ephemeral wrapKey in worker RAM
// so raw tokens never touch mail_message.payload or Runtime audit logs.
import { zEmailSignupConfirmMailPayload } from '@ludy/kernel-contract';
import {
  generateEphemeralOptInWrapKey,
  openEphemeralOptInToken,
  renderSignupConfirmMail,
} from '@ludy/mod-email';
import type { MailTemplate } from './mail-queue.ts';

export const EMAIL_SIGNUP_CONFIRM_TEMPLATE = 'email.signup_confirm';

export const emailConfirmMailTemplate: MailTemplate = {
  async render(input) {
    const parsed = zEmailSignupConfirmMailPayload.parse(input.payload);
    const wrapKey = generateEphemeralOptInWrapKey();
    const issued = await input.execute<{ sealedToken: string }>('email.opt_in_token.issue', {
      contactPointId: parsed.contactPointId,
      topicId: parsed.topicId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      ...(parsed.consentEventId ? { expectedEventId: parsed.consentEventId } : {}),
      wrapKey,
    });
    const rawToken = openEphemeralOptInToken(
      issued.sealedToken,
      wrapKey,
      `email.opt_in_token:${parsed.contactPointId}:${parsed.topicId}`,
    );
    const confirmUrl = new URL(`/-/f/confirm/${encodeURIComponent(rawToken)}`, input.publicUrl).toString();
    return renderSignupConfirmMail(parsed, { confirmUrl });
  },
};
