// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for HR chat PDPL summary_meta guard (#13217):
// exact uppercase system employee codes (NV-<8 hex>) containing CCCD must pass,
// while free-text, mixed-case, embedded, and other sensitive keywords stay refused.
import { describe, expect, it } from 'vitest';
import { isHrChatGroupPayloadSafe, validateHrChatSummaryMeta } from '../src/hr-stage15.ts';

describe('HR chat summary_meta employee code guard (#13217)', () => {
  it('allows titles containing exact uppercase NV-<8 hex> codes including CCCD', () => {
    const allowedTitles = [
      'NV-1ACCCD07',
      'NV-0000CCCD',
      'Ludy HR: Den han danh gia ket thuc thu viec (NV-1ACCCD07)',
      'Ludy HR: Hop dong lao dong sap het han (NV-1ACCCD07)',
      'NV-1ACCCD07 NV-2BCCCD08',
    ];

    for (const title of allowedTitles) {
      expect(validateHrChatSummaryMeta({ title }), title).toEqual({
        ok: true,
        value: { title },
      });
    }

    expect(
      isHrChatGroupPayloadSafe({
        kind: 'probation_milestone_reminder',
        summaryMeta: {
          event: 'probation_milestone_reminder',
          title: 'Ludy HR: Den han danh gia ket thuc thu viec (NV-1ACCCD07)',
        },
        deepLinkPath: '/cty-15/hr/employees?employeeId=01950000-0000-7000-8000-00000000cccd&tab=probation',
        text: 'Ludy HR: Den han danh gia ket thuc thu viec (NV-1ACCCD07)',
      }),
    ).toBe(true);
  });

  it('refuses free-text, lowercase, malformed, embedded, and other sensitive keywords', () => {
    const refusedTitles = [
      'CCCD 079123456789',
      'số CCCD',
      'luong',
      'lương',
      'cccd123',
      'my_cccd',
      'nv-1acccd07',
      'NV-1acccd07',
      'NV-1ACCCD0',
      'NV-1ACCCD070',
      'XNV-1ACCCD07',
      'my_NV-1ACCCD07',
      'sốNV-1ACCCD07',
      'so\u0302\u0301NV-1ACCCD07',
      's\u0301NV-1ACCCD07',
      'NV-1ACCCD07\u0301',
      'lu\u031bo\u031bng',
      'NV-1ACCCD07-CCCD',
      'bot12345:NV-1ACCCD07',
      'hooks.slack.com/services/NV-1ACCCD07',
      'Ludy HR: luong NV-1ACCCD07',
      `${'a'.repeat(190)} NV-1ACCCD07`,
    ];

    for (const title of refusedTitles) {
      expect(validateHrChatSummaryMeta({ title }), title).toMatchObject({
        ok: false,
        code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD',
      });
    }

    expect(
      isHrChatGroupPayloadSafe({
        kind: 'probation_milestone_reminder',
        text: 'Ludy HR: CCCD 079123456789',
      }),
    ).toBe(false);
    expect(
      isHrChatGroupPayloadSafe({
        kind: 'probation_milestone_reminder',
        text: 'Ludy HR: nv-1acccd07',
      }),
    ).toBe(false);
  });
});
