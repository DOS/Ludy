// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12C (#6672, S12-3): Candidate recruiting email template adapter for Email E1-E4.
import { HR_CANDIDATE_EMAIL_TEMPLATE, renderCandidateRecruitingMail } from '@ludy/mod-hr';
import type { MailTemplate } from './mail-queue.ts';

export { HR_CANDIDATE_EMAIL_TEMPLATE };

export const hrCandidateEmailMailTemplate: MailTemplate = {
  async render(input) {
    return renderCandidateRecruitingMail(input.payload, {
      publicUrl: input.publicUrl,
      brand: input.brand,
    });
  },
};
