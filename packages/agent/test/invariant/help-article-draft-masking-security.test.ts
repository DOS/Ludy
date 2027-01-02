// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PII-masking security invariants for Dy's Help Center FAQ draft extraction (#13476):
// - Literals crossing char 800 are masked in full on the bounded 2000-char window before clean slicing.
// - Pre-truncated 800-char trailing fragments that are prefixes of known emails, phones (including
//   local 0... to international +84 ... variants), order codes, addresses, or names are masked or dropped.
// - Alternating space + invisible character padding collapses in one pass and cannot push truncated
//   literals past the trailing-prefix scan window.
// - Residual-only literals (mixed-accent names, parenthesized phones) crossing char 800 drop the line
//   because hasResidualKnownLiteral runs on the unsliced masked window before slicing to 800 chars.
// - Stored known PII whose word breaks use invisible characters (U+3164, U+FEFF, U+200B, mixed) still
//   masks plain names and addresses and refuses leaked drafts.
// - Case-insensitive placeholder echo handling during residual check and fail-closed output refusal.
// Part of the invariant suite: keep self-contained (import only vitest and ../../src/index.ts).
import { describe, expect, it } from 'vitest';
import {
  HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX,
  buildHelpArticleDraftPrompt,
  scrubHelpFaqConversationText,
  validateHelpArticleDraftOutput,
} from '../../src/index.ts';

describe('Help Center FAQ draft PII-masking invariants (#13476)', () => {
  it('masks literals crossing char 800 and trailing fragments cut at the 800-char limit', () => {
    const knownPii = {
      names: ['Nguyễn Văn An'],
      phones: ['+84 912 345 678'],
      emails: ['minhanh@example.com'],
      addresses: ['123 Lê Lợi, Quận 1'],
      orderCodes: ['DH-2026-0091'],
    };

    // 1. Pre-truncated 800-char strings ending with a prefix of a known literal.
    const make800 = (tail: string): string => {
      const padLen = HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX - tail.length;
      return `${'x'.repeat(Math.max(0, padLen - 1))} ${tail}`;
    };

    const nameCut = scrubHelpFaqConversationText(make800('Nguyễn Văn'), knownPii);
    expect(nameCut.length).toBeLessThanOrEqual(HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX);
    expect(nameCut).not.toContain('Nguyễn');
    expect(nameCut).not.toContain('Văn');
    expect(nameCut).not.toContain('[KHACH_');

    const foldedCut = scrubHelpFaqConversationText(make800('Nguyen\u200bVan'), knownPii);
    expect(foldedCut.length).toBeLessThanOrEqual(HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX);
    expect(foldedCut).not.toContain('Nguyen');
    expect(foldedCut).not.toContain('Van');

    // Alternating space + invisible padding cannot push a truncated literal past the scan window.
    const paddedTail = `Nguyễn${' \u200b'.repeat(20)}Văn`;
    const paddedCut = scrubHelpFaqConversationText(make800(paddedTail), knownPii);
    expect(paddedCut.length).toBeLessThanOrEqual(HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX);
    expect(paddedCut).not.toContain('Nguyễn');
    expect(paddedCut).not.toContain('Văn');
    expect(paddedCut).toContain('[KHACH_HANG]');

    const emailCut = scrubHelpFaqConversationText(make800('minhanh@ex'), knownPii);
    expect(emailCut.length).toBeLessThanOrEqual(HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX);
    expect(emailCut).not.toContain('minhanh');
    expect(emailCut).toContain('[EMAIL]');

    const phoneCut = scrubHelpFaqConversationText(make800('0912 345'), knownPii);
    expect(phoneCut.length).toBeLessThanOrEqual(HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX);
    expect(phoneCut).not.toContain('0912');
    expect(phoneCut).toContain('[SDT]');

    // Local-stored phone (0...) also masks truncated +84 prefixes.
    const intlPhoneCut = scrubHelpFaqConversationText(make800('+84 912 34'), { phones: ['0912345678'] });
    expect(intlPhoneCut.length).toBeLessThanOrEqual(HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX);
    expect(intlPhoneCut).not.toContain('912');
    expect(intlPhoneCut).toContain('[SDT]');

    const phoneAfterDigits = scrubHelpFaqConversationText(make800('99 0912 345'), knownPii);
    expect(phoneAfterDigits.length).toBeLessThanOrEqual(HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX);
    expect(phoneAfterDigits).not.toContain('0912');
    expect(phoneAfterDigits).toContain('99 [SDT]');

    const orderCut = scrubHelpFaqConversationText(make800('DH-2026-'), knownPii);
    expect(orderCut.length).toBeLessThanOrEqual(HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX);
    expect(orderCut).not.toContain('DH-2026');
    expect(orderCut).toContain('[MA_DON]');

    const addressCut = scrubHelpFaqConversationText(make800('123 Lê Lợi, Q'), knownPii);
    expect(addressCut.length).toBeLessThanOrEqual(HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX);
    expect(addressCut).not.toContain('123 Lê Lợi');
    expect(addressCut).toContain('[DIA_CHI]');

    // 2. Full body > 800 chars where a known literal crosses the 800-char mark: masked before slicing cleanly.
    const crossing = `${'a '.repeat(397)}Nguyễn Văn An, cảm ơn shop đã hỗ trợ ạ.`;
    const scrubbedCrossing = scrubHelpFaqConversationText(crossing, knownPii);
    expect(scrubbedCrossing.length).toBeLessThanOrEqual(HELP_ARTICLE_DRAFT_MESSAGE_CHARS_MAX);
    expect(scrubbedCrossing).not.toContain('Nguyễn');
    expect(scrubbedCrossing).not.toContain('Văn');
    expect(scrubbedCrossing).not.toContain('[KHACH_');

    // 3. Long invisible run before a known name is collapsed so the name is still masked in full.
    const zwspPadded = `Giao cho Nguyễn${'\u200b'.repeat(2_000)}Văn An nhé`;
    expect(scrubHelpFaqConversationText(zwspPadded, knownPii)).toBe('Giao cho [KHACH_HANG] nhé');

    // 4. Short untruncated messages are not stripped by trailing-prefix rules.
    expect(scrubHelpFaqConversationText('Chào shop, mình muốn hỏi thêm', knownPii)).toBe(
      'Chào shop, mình muốn hỏi thêm',
    );

    // 5. Residual-only literals (mixed-accent name, parenthesized phone) crossing char 800 drop the line
    // because hasResidualKnownLiteral runs on the unsliced masked window before slicing to 800 chars.
    const mixedAccentCrossing = `${'a '.repeat(397)}Nguyễn Van An, cảm ơn shop đã hỗ trợ ạ.`;
    const parenPhoneCrossing = `${'a '.repeat(396)}(0912) 345 678, cảm ơn shop đã hỗ trợ ạ.`;
    const builtCrossing = buildHelpArticleDraftPrompt({
      knownPii: { names: ['Nguyễn Văn An'], phones: ['0912345678'] },
      messages: [
        { direction: 'in', body: mixedAccentCrossing },
        { direction: 'in', body: parenPhoneCrossing },
        { direction: 'out', body: 'Dạ shop hỗ trợ đổi trả miễn phí trong 7 ngày ạ.' },
      ],
    });
    expect(builtCrossing.prompt).not.toContain('Nguyễn');
    expect(builtCrossing.prompt).not.toContain('Van');
    expect(builtCrossing.prompt).not.toContain('0912');
    expect(builtCrossing.prompt).not.toContain('345');
    expect(builtCrossing.prompt).toContain('Support: Dạ shop hỗ trợ đổi trả miễn phí trong 7 ngày ạ.');
  });

  it('masks plain names and addresses when stored known PII uses invisible characters as word breaks', () => {
    for (const sep of ['\u3164', '\uFEFF', '\u200B', ' \uFEFF ']) {
      const knownPii = {
        names: [`Nguyễn${sep}Văn${sep}An`],
        addresses: [`123${sep}Lê${sep}Lợi`],
      };
      expect(scrubHelpFaqConversationText('Giao cho Nguyễn Văn An tại 123 Lê Lợi', knownPii)).toBe(
        'Giao cho [KHACH_HANG] tại [DIA_CHI]',
      );
      expect(scrubHelpFaqConversationText('Giao cho Nguyen Van An', knownPii)).toBe(
        'Giao cho [KHACH_HANG]',
      );
      expect(
        validateHelpArticleDraftOutput(
          { title: 'Đổi trả', summary: 'Cho Nguyễn Văn An', bodyMd: 'Nội dung hướng dẫn đổi trả.' },
          knownPii,
        ),
      ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    }
  });

  it('preserves case-insensitive flag when stripping placeholder echoes during residual check', () => {
    const built = buildHelpArticleDraftPrompt({
      knownPii: { names: ['Nguyễn Văn An'] },
      messages: [
        { direction: 'out', body: 'Dạ shop gửi mẫu [khach_hang] tham khảo chính sách đổi trả 7 ngày.' },
      ],
    });
    expect(built.prompt).toContain('Dạ shop gửi mẫu [khach_hang] tham khảo chính sách đổi trả 7 ngày.');
    expect(
      validateHelpArticleDraftOutput({
        title: 'Chính sách đổi trả',
        summary: 'Tóm tắt',
        bodyMd: 'Chào [khach_hang], vui lòng liên hệ hỗ trợ.',
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });
});
