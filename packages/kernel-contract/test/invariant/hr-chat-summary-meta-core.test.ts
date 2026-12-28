// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant for HR chat summary_meta PDPL guard (#13217):
// exact uppercase system employee codes (NV-<8 hex>) containing CCCD may pass,
// while free-text, NFC/NFD embedded, combining-mark, lowercase, malformed, and
// other sensitive keywords must remain refused.
import { describe, expect, it } from 'vitest';
import { isHrChatGroupPayloadSafe, validateHrChatSummaryMeta } from '../../src/hr-stage15.ts';

describe('invariant: HR chat summary_meta PDPL guard (#13217)', () => {
  it('refuses PDPL keywords, NFD/combining-mark embeddings, lowercase and malformed NV codes', () => {
    const refused = [
      'CCCD 079123456789',
      'số CCCD',
      'so\u0302\u0301 CCCD',
      'luong',
      'lương',
      'lu\u031bo\u031bng',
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
      'NV-1ACCCD07-CCCD',
      'bot12345:NV-1ACCCD07',
      'hooks.slack.com/services/NV-1ACCCD07',
      'Ludy HR: luong NV-1ACCCD07',
    ];

    for (const title of refused) {
      expect(validateHrChatSummaryMeta({ title }), title).toMatchObject({
        ok: false,
        code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD',
      });
      expect(
        isHrChatGroupPayloadSafe({
          kind: 'probation_milestone_reminder',
          text: title,
        }),
        title,
      ).toBe(false);
    }

    // Over-length metadata check runs on raw length before stripping NV-<8 hex>.
    // Group message `text` is a formatted message with no 200-char cap, so assert
    // the length limit through summaryMeta.
    const overLength = `${'a'.repeat(190)} NV-1ACCCD07`;
    expect(validateHrChatSummaryMeta({ title: overLength })).toMatchObject({
      ok: false,
      code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD',
    });
    expect(
      isHrChatGroupPayloadSafe({
        kind: 'probation_milestone_reminder',
        summaryMeta: { title: overLength },
      }),
    ).toBe(false);
  });

  it('allows only exact uppercase NV-<8 hex> system codes including adjacent codes', () => {
    for (const title of [
      'NV-1ACCCD07',
      'NV-0000CCCD',
      'Ludy HR: Den han danh gia ket thuc thu viec (NV-1ACCCD07)',
      'NV-1ACCCD07 NV-2BCCCD08',
    ]) {
      expect(validateHrChatSummaryMeta({ title }), title).toEqual({
        ok: true,
        value: { title },
      });
      expect(
        isHrChatGroupPayloadSafe({
          kind: 'probation_milestone_reminder',
          summaryMeta: { title },
          text: title,
        }),
        title,
      ).toBe(true);
    }
  });
});
