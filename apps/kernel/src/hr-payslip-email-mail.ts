// SPDX-License-Identifier: AGPL-3.0-only
// Stage 10A (#2539 S10-1): link-only PDPL-safe payslip & 03/TNCN notification mail template.
import { HR_PAYSLIP_EMAIL_TEMPLATE, renderPayslipNotificationMail } from '@ludy/mod-hr';
import type { MailTemplate } from './mail-queue.ts';

export { HR_PAYSLIP_EMAIL_TEMPLATE };

export const hrPayslipEmailMailTemplate: MailTemplate = {
  async render(input) {
    return renderPayslipNotificationMail(input.payload, {
      publicUrl: input.publicUrl,
      brand: input.brand,
    });
  },
};
