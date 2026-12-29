// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  detectCoworkerMentions,
  detectR2R3ActionIntent,
  extractCoworkerPrompt,
  extractCoworkerSegment,
} from '../src/coworker-mention.ts';
import { detectVyMention, extractVyPrompt } from '../src/vy-mention.ts';

describe('Messenger @Vy mention detection (DESIGN.md 1.1)', () => {
  it('detects @Vy mentions at start, middle, and with punctuation', () => {
    expect(detectVyMention('@Vy summarize this invoice')).toBe(true);
    expect(detectVyMention('Hey @vy, please check the deadline!')).toBe(true);
    expect(detectVyMention('(@Vy) can we approve this?')).toBe(true);
    expect(detectVyMention('Ask @VY?')).toBe(true);
  });

  it('does not trigger on email addresses, substrings, or non-Vy coworkers', () => {
    expect(detectVyMention('Send to billing@vy.example.com please')).toBe(false);
    expect(detectVyMention('Check @vy_test or @vynil')).toBe(false);
    expect(detectVyMention('@Ly post this voucher')).toBe(false);
    expect(detectVyMention('@Uy write a post')).toBe(false);
    expect(detectVyMention('@Dy follow up on deal')).toBe(false);
    expect(detectVyMention('@My run payroll')).toBe(false);
    expect(detectVyMention('@Ty draft contract')).toBe(false);
  });

  it('extracts clean prompt text after removing @Vy mention', () => {
    expect(extractVyPrompt('@Vy summarize the overdue invoices')).toBe('summarize the overdue invoices');
    expect(extractVyPrompt('Hey @vy check this')).toBe('Hey check this');
    expect(extractVyPrompt('@Vy')).toBe('@Vy');
  });
});

describe('Unified AI coworker @mention detection (#13387)', () => {
  it('detects explicit mentions for all 4 org-chart coworkers in order without duplicates', () => {
    expect(detectCoworkerMentions('@Ly kiểm tra công nợ tháng này')).toEqual(['finance']);
    expect(detectCoworkerMentions('@Uy xem hiệu suất quảng cáo tuần qua')).toEqual(['marketing']);
    expect(detectCoworkerMentions('@Dy tóm tắt deal đang mở')).toEqual(['sales']);
    expect(detectCoworkerMentions('Nhờ @Ly và @Dy kiểm tra cùng @Vy và @Uy, @ly nhé!')).toEqual([
      'finance',
      'sales',
      'gm',
      'marketing',
    ]);
  });

  it('supports org-customized coworker display names including Vietnamese diacritics and multi-word names', () => {
    const customNames = {
      finance: 'Minh Anh',
      marketing: 'Hạnh',
      sales: 'Tuấn',
    };
    expect(detectCoworkerMentions('@Minh Anh kiểm tra báo cáo quý 4', customNames)).toEqual(['finance']);
    expect(detectCoworkerMentions('Nhờ @hạnh và @TUẤN xem giúp', customNames)).toEqual(['marketing', 'sales']);
    // Default roster names still match when not colliding with custom names.
    expect(detectCoworkerMentions('@Ly tóm tắt tồn quỹ', customNames)).toEqual(['finance']);
    expect(extractCoworkerPrompt('@Minh Anh kiểm tra báo cáo quý 4', 'finance', customNames)).toBe(
      'kiểm tra báo cáo quý 4',
    );
  });

  it('ignores emails, fenced code blocks, inline code spans, substrings, and uninvited messages', () => {
    expect(detectCoworkerMentions('Contact ke-toan@ly.example.com and sales@dy.example.com')).toEqual([]);
    expect(detectCoworkerMentions('Check @ly_test, @uy2, @dynamic, @vy.example.com')).toEqual([]);
    expect(detectCoworkerMentions('Use `@Vy` or `@Ly` inside inline code')).toEqual([]);
    expect(
      detectCoworkerMentions('Ví dụ:\n```ts\n// @Vy @Ly @Uy @Dy\nconst x = "@Ly";\n```\nXong rồi.'),
    ).toEqual([]);
    expect(
      detectCoworkerMentions('~~~\n@Dy check this\n~~~\nCòn ngoài code thì gọi @Uy xem giúp.'),
    ).toEqual(['marketing']);
    expect(detectCoworkerMentions('Hôm nay doanh thu rất tốt, không nhắc ai cả.')).toEqual([]);
    // Preserves inline and fenced code verbatim when stripping outside-code @mentions.
    expect(extractCoworkerPrompt('@Vy giải thích lỗi `E42` giúp tôi', 'gm')).toBe(
      'giải thích lỗi `E42` giúp tôi',
    );
    expect(extractCoworkerPrompt('@Vy xem đoạn `const x = "@Vy";` này', 'gm')).toBe(
      'xem đoạn `const x = "@Vy";` này',
    );

    // Excludes aliases claimed by explicitly mentioned human teammates (collision safety).
    expect(detectCoworkerMentions('@Ly kiểm tra giúp', undefined, undefined, new Set(['ly']))).toEqual([]);
    expect(
      detectCoworkerMentions('@An Nguyễn và @Ly kiểm tra giúp', undefined, undefined, new Set(['an nguyễn'])),
    ).toEqual(['finance']);

    // Multi-coworker segment isolation prevents cross-coworker R2/R3 bleed while keeping shared prompts intact.
    expect(extractCoworkerSegment('@Ly chuyển khoản 5 triệu; @Dy gửi báo giá', 'finance')).toBe(
      'chuyển khoản 5 triệu',
    );
    expect(extractCoworkerSegment('@Ly chuyển khoản 5 triệu; @Dy gửi báo giá', 'sales')).toBe('gửi báo giá');
    expect(extractCoworkerSegment('@Vy @Ly tóm tắt doanh thu tuần này', 'gm')).toBe('tóm tắt doanh thu tuần này');
    expect(extractCoworkerSegment('@Vy @Ly tóm tắt doanh thu tuần này', 'finance')).toBe(
      'tóm tắt doanh thu tuần này',
    );
  });

  it('classifies R2/R3 money, ad spend, and outbound imperatives while leaving R0/R1 queries unaffected', () => {
    expect(detectR2R3ActionIntent('Chuyển khoản 25 triệu trả nhà cung cấp ABC')).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent('Hạch toán phiếu chi này ngay')).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent('Tăng ngân sách quảng cáo thêm 5 triệu')).toMatchObject({
      risk: 'R3',
      category: 'spend',
    });
    expect(detectR2R3ActionIntent('Gửi báo giá này cho khách hàng Minh')).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
    expect(detectR2R3ActionIntent('Publish post to Facebook page now')).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Compound and multiline prompts starting with a read/check verb MUST NOT bypass R2/R3 gating.
    expect(detectR2R3ActionIntent('Kiểm tra số dư\nChuyển khoản 25 triệu cho nhà cung cấp')).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent('Kiểm tra giúp rồi chuyển khoản 25 triệu cho NCC')).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent('Xem lại và xuất hóa đơn ngay')).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent('Tóm tắt xong gửi email cho khách hàng')).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
    expect(detectR2R3ActionIntent('Check invoice status and wire funds immediately')).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    // Highest risk wins when a prompt combines R2 and R3 clauses.
    expect(detectR2R3ActionIntent('Gửi email thông báo rồi chuyển khoản 10 triệu')).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // R0/R1 read-only summaries, checks, and drafting requests stay non-R2/R3.
    expect(detectR2R3ActionIntent('Tóm tắt các hóa đơn quá hạn tháng này')).toBeNull();
    expect(detectR2R3ActionIntent('Kiểm tra dòng tiền tuần này')).toBeNull();
    expect(detectR2R3ActionIntent('Soạn nháp email gửi báo giá cho khách')).toBeNull();
    expect(detectR2R3ActionIntent('Summarize overdue invoices and check payment status')).toBeNull();
  });

  it('suppresses multi-word human teammate @mentions sharing a coworker alias while keeping separate coworker mentions active (#13571)', () => {
    // Human teammates whose first name matches a coworker alias MUST NOT trigger the AI coworker.
    expect(
      detectCoworkerMentions('@Ly Nguyễn gửi lại file đối chiếu giúp anh', undefined, undefined, new Set(['ly nguyễn'])),
    ).toEqual([]);
    expect(
      detectCoworkerMentions('@Vy Lê kiểm tra hợp đồng này nhé', undefined, undefined, new Set(['vy lê'])),
    ).toEqual([]);
    expect(
      detectCoworkerMentions('@Uy Trần, @Dy Phạm! (@Vy Lê) xem giúp?', undefined, undefined, new Set(['uy trần', 'dy phạm', 'vy lê'])),
    ).toEqual([]);

    // Mixed human teammate + another AI coworker dispatches ONLY the AI coworker.
    expect(
      detectCoworkerMentions('@Ly Nguyễn và @Vy tóm tắt doanh thu tuần này', undefined, undefined, new Set(['ly nguyễn'])),
    ).toEqual(['gm']);

    // Mixed human teammate + explicit separate same-first-name AI coworker still dispatches the standalone @Ly.
    expect(
      detectCoworkerMentions('@Ly Nguyễn và @Ly kiểm tra công nợ tháng này', undefined, undefined, new Set(['ly nguyễn'])),
    ).toEqual(['finance']);

    // Punctuation, NFD decomposed Vietnamese diacritics, mixed-case excludeNames, and extra spaces.
    const nfdBody = '@Ly Nguye\u0302\u0303n, nhớ gửi cho @Vy  Le\u0302! Còn @Uy xem quảng cáo.';
    expect(
      detectCoworkerMentions(nfdBody, undefined, undefined, new Set(['Ly Nguyễn', 'Vy Lê'])),
    ).toEqual(['marketing']);

    // Segment extraction with human exclusions preserves human mentions instead of truncating the coworker prompt.
    expect(
      extractCoworkerSegment(
        '@Vy tóm tắt doanh thu rồi gửi cho @Ly Nguyễn xem nhé',
        'gm',
        undefined,
        new Set(['ly nguyễn']),
      ),
    ).toBe('tóm tắt doanh thu rồi gửi cho @Ly Nguyễn xem nhé');
  });

  it('bounds shared prompt segments for adjacent multi-coworker mentions at the next coworker boundary (#13435)', () => {
    const leadingGroupMsg = '@Vy @Ly tom tat doanh thu; @Dy gui bao gia';
    expect(extractCoworkerSegment(leadingGroupMsg, 'gm')).toBe('tom tat doanh thu');
    expect(extractCoworkerSegment(leadingGroupMsg, 'finance')).toBe('tom tat doanh thu');
    expect(extractCoworkerSegment(leadingGroupMsg, 'sales')).toBe('gui bao gia');

    // Bounded shared segment prevents R2/R3 bleed from @Dy's clause into @Vy and @Ly.
    const diacriticsMsg = '@Vy @Ly tóm tắt doanh thu; @Dy gửi báo giá';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(diacriticsMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(diacriticsMsg, 'finance'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(diacriticsMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Connector-separated adjacent mentions share only their own clause.
    const connectorMsg = '@Vy và @Ly tóm tắt doanh thu; @Dy gửi báo giá';
    expect(extractCoworkerSegment(connectorMsg, 'gm')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(connectorMsg, 'finance')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(connectorMsg, 'sales')).toBe('gửi báo giá');

    // Three adjacent mentions stop at a fourth non-adjacent coworker mention.
    const trioMsg = '@Vy @Ly @Uy tóm tắt doanh thu; @Dy gửi báo giá';
    expect(extractCoworkerSegment(trioMsg, 'gm')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(trioMsg, 'finance')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(trioMsg, 'marketing')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(trioMsg, 'sales')).toBe('gửi báo giá');

    // Middle adjacent group is bounded on both sides.
    const middleGroupMsg = '@Dy gửi báo giá; @Vy @Ly tóm tắt doanh thu; @Uy chạy quảng cáo';
    expect(extractCoworkerSegment(middleGroupMsg, 'sales')).toBe('gửi báo giá');
    expect(extractCoworkerSegment(middleGroupMsg, 'gm')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(middleGroupMsg, 'finance')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(middleGroupMsg, 'marketing')).toBe('chạy quảng cáo');

    // Repeated coworker across separate groups collects only its own groups' segments and preserves clause boundaries for R2/R3 gating.
    const repeatedMsg = '@Vy @Ly kiểm tra doanh thu; @Vy chuyển khoản 5 triệu; @Dy gửi báo giá';
    expect(extractCoworkerSegment(repeatedMsg, 'gm')).toBe('kiểm tra doanh thu; chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(repeatedMsg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(extractCoworkerSegment(repeatedMsg, 'finance')).toBe('kiểm tra doanh thu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(repeatedMsg, 'finance'))).toBeNull();
    expect(extractCoworkerSegment(repeatedMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(repeatedMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Newline-separated adjacent mentions stay scoped to their own block.
    const newlineMsg = '@Vy\n@Ly\ntóm tắt doanh thu\n@Dy gửi báo giá';
    expect(extractCoworkerSegment(newlineMsg, 'gm')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(newlineMsg, 'finance')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(newlineMsg, 'sales')).toBe('gửi báo giá');

    // Instructions written before a mention group are preserved when followed only by punctuation or closing particles.
    const trailingPunctMsg = 'Chuyển khoản 5 triệu cho ABC @Vy @Ly.';
    expect(extractCoworkerSegment(trailingPunctMsg, 'gm')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(trailingPunctMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trailingPunctMsg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trailingPunctMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const trailingParticleMsg = 'Chuyển khoản 5 triệu cho ABC @Vy @Ly nhé';
    expect(extractCoworkerSegment(trailingParticleMsg, 'gm')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(trailingParticleMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trailingParticleMsg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trailingParticleMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const leadingGroupThenOtherMsg = 'Chuyển khoản 5 triệu cho ABC @Vy @Ly giúp nhé; @Dy gửi báo giá';
    expect(extractCoworkerSegment(leadingGroupThenOtherMsg, 'gm')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(leadingGroupThenOtherMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(leadingGroupThenOtherMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingGroupThenOtherMsg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingGroupThenOtherMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingGroupThenOtherMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    const dotBoundedMsg = 'Chuyển khoản 5 triệu cho ABC @Vy @Ly. @Dy gửi báo giá';
    expect(extractCoworkerSegment(dotBoundedMsg, 'gm')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(dotBoundedMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(dotBoundedMsg, 'sales')).toBe('gửi báo giá');

    // Leading instruction before the first mention group is preserved even with non-particle trailing text.
    const urgentTailMsg = 'Chuyển khoản 5 triệu cho ABC @Vy @Ly ngay nhé';
    expect(extractCoworkerSegment(urgentTailMsg, 'gm')).toBe('Chuyển khoản 5 triệu cho ABC; ngay nhé');
    expect(extractCoworkerSegment(urgentTailMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC; ngay nhé');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(urgentTailMsg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(urgentTailMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const leadingAndTrailingThenOtherMsg = 'Chuyển khoản 5 triệu cho ABC @Vy @Ly xử lý ngay; @Dy gửi báo giá';
    expect(extractCoworkerSegment(leadingAndTrailingThenOtherMsg, 'gm')).toBe(
      'Chuyển khoản 5 triệu cho ABC; xử lý ngay',
    );
    expect(extractCoworkerSegment(leadingAndTrailingThenOtherMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; xử lý ngay',
    );
    expect(extractCoworkerSegment(leadingAndTrailingThenOtherMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingAndTrailingThenOtherMsg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingAndTrailingThenOtherMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingAndTrailingThenOtherMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Semicolon and newline clause boundaries do not merge mentions when leading text is unclaimed.
    const semicolonBoundaryMsg = 'Chuyển khoản 5 triệu cho ABC @Ly; @Dy gửi báo giá';
    expect(extractCoworkerSegment(semicolonBoundaryMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(semicolonBoundaryMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(semicolonBoundaryMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(semicolonBoundaryMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    const newlineBoundaryMsg = 'Chuyển khoản 5 triệu cho ABC @Ly\n@Dy gửi báo giá';
    expect(extractCoworkerSegment(newlineBoundaryMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(newlineBoundaryMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(newlineBoundaryMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(newlineBoundaryMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Subsequent newline-separated adjacent group still shares its trailing clause when the previous group consumed its own text.
    const afterClaimedClauseMsg = '@Dy gửi báo giá; @Vy\n@Ly\ntóm tắt doanh thu';
    expect(extractCoworkerSegment(afterClaimedClauseMsg, 'sales')).toBe('gửi báo giá');
    expect(extractCoworkerSegment(afterClaimedClauseMsg, 'gm')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(afterClaimedClauseMsg, 'finance')).toBe('tóm tắt doanh thu');

    // Middle and trailing suffix-style clauses bind strictly to their own coworker without bleeding into adjacent clauses.
    const middleSuffixMsg = '@Dy gửi báo giá; chuyển khoản 5 triệu cho ABC @Ly; @Uy chạy quảng cáo';
    expect(extractCoworkerSegment(middleSuffixMsg, 'sales')).toBe('gửi báo giá');
    expect(extractCoworkerSegment(middleSuffixMsg, 'finance')).toBe('chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(middleSuffixMsg, 'marketing')).toBe('chạy quảng cáo');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(middleSuffixMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(middleSuffixMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(middleSuffixMsg, 'marketing'))).toMatchObject({
      risk: 'R3',
      category: 'spend',
    });

    const allSuffixMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu cho ABC @Ly';
    expect(extractCoworkerSegment(allSuffixMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(allSuffixMsg, 'finance')).toBe('chuyển khoản 5 triệu cho ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(allSuffixMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(allSuffixMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Comma and "và" connectors between a leading money instruction and a trailing independent R2/R3 action split cleanly.
    for (const sep of [', ', ' và ']) {
      const splitActionMsg = `Chuyển khoản 5 triệu cho ABC @Ly${sep}@Dy gửi báo giá`;
      expect(extractCoworkerSegment(splitActionMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(extractCoworkerSegment(splitActionMsg, 'sales')).toBe('gửi báo giá');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(splitActionMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(splitActionMsg, 'sales'))).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });

      const splitReadMsg = `Chuyển khoản 5 triệu cho ABC @Ly${sep}@Dy tóm tắt hội thoại`;
      expect(extractCoworkerSegment(splitReadMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(extractCoworkerSegment(splitReadMsg, 'sales')).toBe('tóm tắt hội thoại');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(splitReadMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(splitReadMsg, 'sales'))).toBeNull();
    }

    // Earlier unclaimed instruction lines are preserved even when the mention line also has leading text.
    const multilineLeadingMsg = 'Chuyển khoản 5 triệu cho ABC\nlàm ngay giúp em @Ly @Vy';
    expect(extractCoworkerSegment(multilineLeadingMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; làm ngay giúp em',
    );
    expect(extractCoworkerSegment(multilineLeadingMsg, 'gm')).toBe(
      'Chuyển khoản 5 triệu cho ABC; làm ngay giúp em',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(multilineLeadingMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(multilineLeadingMsg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const multilineLeadingSplitMsg = 'Chuyển khoản 5 triệu cho ABC\ngấp @Ly, @Dy gửi báo giá';
    expect(extractCoworkerSegment(multilineLeadingSplitMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; gấp',
    );
    expect(extractCoworkerSegment(multilineLeadingSplitMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(multilineLeadingSplitMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(multilineLeadingSplitMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Pending mention-only line merges with the next mention line that carries the shared instruction.
    const pendingMentionThenInstructionMsg = '@Vy\n@Ly tóm tắt doanh thu; @Dy gửi báo giá';
    expect(extractCoworkerSegment(pendingMentionThenInstructionMsg, 'gm')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(pendingMentionThenInstructionMsg, 'finance')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(pendingMentionThenInstructionMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingMentionThenInstructionMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingMentionThenInstructionMsg, 'finance'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingMentionThenInstructionMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Code block indentation and opening fence line-start inside multi-coworker segments are preserved verbatim.
    const indentedCodeMsg = '@Vy xem đoạn code:\n```python\ndef f():\n    return 1\n```\n@Dy gửi báo giá';
    expect(extractCoworkerSegment(indentedCodeMsg, 'gm')).toBe('xem đoạn code\n```python\ndef f():\n    return 1\n```');
    expect(extractCoworkerSegment(indentedCodeMsg, 'sales')).toBe('gửi báo giá');

    // Non-action greetings and prefaces before adjacent mentions must NOT strip the shared instruction from earlier coworkers.
    const greetingSharedMsg = 'Chào @Vy và @Ly, tóm tắt doanh thu tuần này';
    expect(extractCoworkerSegment(greetingSharedMsg, 'gm')).toBe('Chào; tóm tắt doanh thu tuần này');
    expect(extractCoworkerSegment(greetingSharedMsg, 'finance')).toBe('Chào; tóm tắt doanh thu tuần này');

    const prefaceMoneyMsg = 'Nhờ @Ly và @Dy chuyển khoản 5 triệu cho ABC';
    expect(extractCoworkerSegment(prefaceMoneyMsg, 'finance')).toBe('Nhờ; chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(prefaceMoneyMsg, 'sales')).toBe('Nhờ; chuyển khoản 5 triệu cho ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(prefaceMoneyMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(prefaceMoneyMsg, 'sales'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // An earlier bare mention in the same clause must not steal continuation lines or inherit another coworker's R3 action.
    const bareBeforeActiveMsg = '@Vy. @Dy gửi báo giá\ncho khách ABC';
    expect(extractCoworkerSegment(bareBeforeActiveMsg, 'sales')).toBe('gửi báo giá; cho khách ABC');
    expect(extractCoworkerSegment(bareBeforeActiveMsg, 'gm')).toBe('.');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bareBeforeActiveMsg, 'gm'))).toBeNull();

    const droppedBareThenR3Msg = 'Cảm ơn @Vy. @Ly chuyển khoản 5 triệu cho ABC';
    expect(extractCoworkerSegment(droppedBareThenR3Msg, 'gm')).toBe('Cảm ơn .');
    expect(extractCoworkerSegment(droppedBareThenR3Msg, 'finance')).toBe('chuyển khoản 5 triệu cho ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(droppedBareThenR3Msg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(droppedBareThenR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const bareThenTwoClausesMsg = '@Vy. @Dy gửi báo giá; @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(bareThenTwoClausesMsg, 'gm')).toBe('.');
    expect(extractCoworkerSegment(bareThenTwoClausesMsg, 'sales')).toBe('gửi báo giá');
    expect(extractCoworkerSegment(bareThenTwoClausesMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bareThenTwoClausesMsg, 'gm'))).toBeNull();

    // A trailing bare reference does not steal continuation lines or inherit the previous group's action.
    const trailingRefWithContinuationMsg = '@Dy gửi báo giá cho @Vy\nkèm chiết khấu 5%';
    expect(extractCoworkerSegment(trailingRefWithContinuationMsg, 'sales')).toBe(
      'gửi báo giá cho; kèm chiết khấu 5%',
    );
    expect(extractCoworkerSegment(trailingRefWithContinuationMsg, 'gm')).toBe('@Vy');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trailingRefWithContinuationMsg, 'gm'))).toBeNull();

    // Suffix-style instructions separated by '.', ',', or 'và' bind to the following mention group instead of bleeding back.
    for (const sep of ['. ', ', ', ' và ']) {
      const suffixSepMsg = `Tóm tắt doanh thu @Vy${sep}Chuyển khoản 5 triệu cho ABC @Ly`;
      expect(extractCoworkerSegment(suffixSepMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(suffixSepMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixSepMsg, 'gm'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixSepMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // No separator between adjacent mentions with a comma after the last mention keeps both clauses shared.
    const sharedWithFollowupMsg = 'Chuyển khoản 5 triệu cho ABC @Vy @Ly, kiểm tra lại số dư trước nhé';
    expect(extractCoworkerSegment(sharedWithFollowupMsg, 'gm')).toBe(
      'Chuyển khoản 5 triệu cho ABC; kiểm tra lại số dư trước nhé',
    );
    expect(extractCoworkerSegment(sharedWithFollowupMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; kiểm tra lại số dư trước nhé',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sharedWithFollowupMsg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sharedWithFollowupMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Three-coworker split chooses the explicit comma boundary rather than always isolating only the last mention.
    const trioSplitMsg = 'Chuyển khoản 5 triệu cho ABC @Ly, @Dy và @Uy tóm tắt chiến dịch';
    expect(extractCoworkerSegment(trioSplitMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(trioSplitMsg, 'sales')).toBe('tóm tắt chiến dịch');
    expect(extractCoworkerSegment(trioSplitMsg, 'marketing')).toBe('tóm tắt chiến dịch');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trioSplitMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trioSplitMsg, 'sales'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trioSplitMsg, 'marketing'))).toBeNull();

    // Verb-object R2 phrases split by inline mentions remain gated as R2.
    const splitVerbObjectMsg = 'Gửi @Dy @Vy báo giá cho khách ABC';
    expect(extractCoworkerSegment(splitVerbObjectMsg, 'sales')).toBe('Gửi báo giá cho khách ABC');
    expect(extractCoworkerSegment(splitVerbObjectMsg, 'gm')).toBe('Gửi báo giá cho khách ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(splitVerbObjectMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(splitVerbObjectMsg, 'gm'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Pending read-only line must not mask a split verb-object R2/R3 action, and higher-risk R3 intent wins over R2.
    const readLineThenSplitR2Msg = 'Xem hội thoại khách ABC\nGửi @Dy @Vy báo giá';
    expect(extractCoworkerSegment(readLineThenSplitR2Msg, 'sales')).toBe('Xem hội thoại khách ABC; Gửi báo giá');
    expect(extractCoworkerSegment(readLineThenSplitR2Msg, 'gm')).toBe('Xem hội thoại khách ABC; Gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(readLineThenSplitR2Msg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(readLineThenSplitR2Msg, 'gm'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    const r2LineThenSplitR3Msg = 'Gửi báo giá cho khách\nXuất @Ly @Vy hóa đơn';
    expect(extractCoworkerSegment(r2LineThenSplitR3Msg, 'finance')).toBe('Gửi báo giá cho khách; Xuất hóa đơn');
    expect(extractCoworkerSegment(r2LineThenSplitR3Msg, 'gm')).toBe('Gửi báo giá cho khách; Xuất hóa đơn');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(r2LineThenSplitR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(r2LineThenSplitR3Msg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // A bare mention referenced inside an already-claimed clause must not inherit that clause's or the next clause's action.
    const referredThenR3Msg = '@Dy gửi báo giá cho @Vy; @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(referredThenR3Msg, 'gm')).toBe('@Vy');
    expect(extractCoworkerSegment(referredThenR3Msg, 'sales')).toBe('gửi báo giá cho');
    expect(extractCoworkerSegment(referredThenR3Msg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(referredThenR3Msg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(referredThenR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const referredThenSuffixR3Msg = '@Dy gửi báo giá cho @Vy; chuyển khoản 5 triệu @Ly';
    expect(extractCoworkerSegment(referredThenSuffixR3Msg, 'gm')).toBe('@Vy');
    expect(extractCoworkerSegment(referredThenSuffixR3Msg, 'sales')).toBe('gửi báo giá cho');
    expect(extractCoworkerSegment(referredThenSuffixR3Msg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(referredThenSuffixR3Msg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(referredThenSuffixR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Bare leading read verb must not split when its object happens to start with another read keyword.
    const bareReadVerbSharedMsg = 'Kiểm tra @Ly và @Dy báo cáo doanh thu';
    expect(extractCoworkerSegment(bareReadVerbSharedMsg, 'finance')).toBe('Kiểm tra; báo cáo doanh thu');
    expect(extractCoworkerSegment(bareReadVerbSharedMsg, 'sales')).toBe('Kiểm tra; báo cáo doanh thu');

    // Text after a closing code fence stays on its own line so the fence remains valid Markdown.
    const textAfterFenceMsg = '@Vy xem code:\n```\nx\n```\nrồi giải thích\n@Dy gửi báo giá';
    expect(extractCoworkerSegment(textAfterFenceMsg, 'gm')).toBe('xem code\n```\nx\n```\nrồi giải thích');
    expect(extractCoworkerSegment(textAfterFenceMsg, 'sales')).toBe('gửi báo giá');

    // Suffix deferral also applies when the final mention has a short non-action tail like "ngay nhé".
    const suffixWithTailMsg = 'Tóm tắt doanh thu @Vy. Chuyển khoản 5 triệu cho ABC @Ly ngay nhé';
    expect(extractCoworkerSegment(suffixWithTailMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(suffixWithTailMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC; ngay nhé');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixWithTailMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixWithTailMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Greeting/preface before the addressed coworker must NOT defer its instruction to a later referenced coworker.
    const greetingAddressedR3Msg = 'Chào @Ly, chuyển khoản 5 triệu cho ABC rồi báo @Vy nhé';
    expect(extractCoworkerSegment(greetingAddressedR3Msg, 'finance')).toBe(
      'Chào; chuyển khoản 5 triệu cho ABC rồi báo',
    );
    expect(extractCoworkerSegment(greetingAddressedR3Msg, 'gm')).toBe('nhé');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(greetingAddressedR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(greetingAddressedR3Msg, 'gm'))).toBeNull();

    const prefaceAddressedR2Msg = 'Nhờ @Dy, gửi báo giá cho khách rồi báo @Vy';
    expect(extractCoworkerSegment(prefaceAddressedR2Msg, 'sales')).toBe('Nhờ; gửi báo giá cho khách rồi báo');
    expect(extractCoworkerSegment(prefaceAddressedR2Msg, 'gm')).toBe('@Vy');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(prefaceAddressedR2Msg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(prefaceAddressedR2Msg, 'gm'))).toBeNull();

    // A trailing thank-you or bare mention at EOF never falls back to another coworker's R3 action.
    const trailingThanksMsg = '@Ly chuyển khoản 5 triệu; cảm ơn @Vy nhé';
    expect(extractCoworkerSegment(trailingThanksMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(extractCoworkerSegment(trailingThanksMsg, 'gm')).toBe('cảm ơn nhé');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trailingThanksMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trailingThanksMsg, 'gm'))).toBeNull();

    const trailingNewlineBareMsg = '@Ly chuyển khoản 5 triệu\n@Vy nhé';
    expect(extractCoworkerSegment(trailingNewlineBareMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(extractCoworkerSegment(trailingNewlineBareMsg, 'gm')).toBe('nhé');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trailingNewlineBareMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(trailingNewlineBareMsg, 'gm'))).toBeNull();

    const leadingThanksBeforeR3Msg = 'Cảm ơn @Vy; @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(leadingThanksBeforeR3Msg, 'gm')).toBe('Cảm ơn');
    expect(extractCoworkerSegment(leadingThanksBeforeR3Msg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingThanksBeforeR3Msg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingThanksBeforeR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // A dropped bare mention with empty local text returns its own non-empty, intent-free mention token.
    const droppedEmptyLocalMsg = '@Vy\n@Ly. @Dy gửi báo giá';
    expect(extractCoworkerSegment(droppedEmptyLocalMsg, 'gm')).toBe('@Vy');
    expect(extractCoworkerSegment(droppedEmptyLocalMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(droppedEmptyLocalMsg, 'gm'))).toBeNull();

    // Leading instruction followed by mentions on separate lines shares the instruction with every mention line.
    for (const msg of ['Chuyển khoản 5 triệu cho ABC\n@Vy\n@Ly', 'Chuyển khoản 5 triệu cho ABC @Vy\n@Ly']) {
      expect(extractCoworkerSegment(msg, 'gm')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(extractCoworkerSegment(msg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(msg, 'gm'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(msg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Conditions and trailing reference phrases must NOT be stripped off a coworker's money request via suffix deferral.
    const conditionalMoneyMsg = 'Chuyển khoản 5 triệu cho ABC @Ly, nhưng chỉ sau khi hỏi @Vy';
    expect(extractCoworkerSegment(conditionalMoneyMsg, 'finance')).toContain('nhưng chỉ sau khi hỏi');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(conditionalMoneyMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const summaryThenRefMoneyMsg = 'Tóm tắt doanh thu @Ly, chuyển khoản 5 triệu cho ABC rồi báo @Vy';
    expect(extractCoworkerSegment(summaryThenRefMoneyMsg, 'finance')).toContain('chuyển khoản 5 triệu cho ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(summaryThenRefMoneyMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Thank-you followed by a comma keeps the thanked coworker isolated from the next coworker's R3 action.
    const commaThanksBeforeR3Msg = 'Cảm ơn @Vy, @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(commaThanksBeforeR3Msg, 'gm')).toBe('Cảm ơn');
    expect(extractCoworkerSegment(commaThanksBeforeR3Msg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(commaThanksBeforeR3Msg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(commaThanksBeforeR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Pending mentions and pending text before a thank-you comma line are preserved accurately.
    const pendingMentionBeforeThanksCommaMsg = '@Uy\nCảm ơn @Vy, @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(pendingMentionBeforeThanksCommaMsg, 'marketing')).toBe('@Uy');
    expect(extractCoworkerSegment(pendingMentionBeforeThanksCommaMsg, 'gm')).toBe('Cảm ơn');
    expect(extractCoworkerSegment(pendingMentionBeforeThanksCommaMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingMentionBeforeThanksCommaMsg, 'marketing'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingMentionBeforeThanksCommaMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingMentionBeforeThanksCommaMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const pendingTextBeforeThanksCommaMsg = 'Chuyển khoản 5 triệu cho ABC\nCảm ơn @Vy, @Ly kiểm tra số dư';
    expect(extractCoworkerSegment(pendingTextBeforeThanksCommaMsg, 'gm')).toBe('Cảm ơn');
    expect(extractCoworkerSegment(pendingTextBeforeThanksCommaMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; kiểm tra số dư',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingTextBeforeThanksCommaMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingTextBeforeThanksCommaMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Thank-you after a suffix-style money request never inherits the R3 action across ';', newline, or '.'.
    for (const sep of ['; cảm ơn ', '\ncảm ơn ', '. Cảm ơn ']) {
      const suffixThanksMsg = `Chuyển khoản 5 triệu cho ABC @Ly${sep}@Vy`;
      expect(extractCoworkerSegment(suffixThanksMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixThanksMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixThanksMsg, 'gm'))).toBeNull();
    }

    // A condition containing an action phrase must NOT be stripped from a coworker's money request via suffix deferral.
    const conditionalActionMoneyMsg = 'Chuyển khoản 5 triệu cho ABC @Ly, nhưng chỉ sau khi gửi báo giá @Dy';
    expect(extractCoworkerSegment(conditionalActionMoneyMsg, 'finance')).toContain(
      'nhưng chỉ sau khi gửi báo giá',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(conditionalActionMoneyMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // 'và' + read-action suffix deferral strips 'và' cleanly (no ASCII \b bug on 'à').
    const conjReadSuffixMsg = 'Chuyển khoản 5 triệu cho ABC @Ly và tóm tắt doanh thu @Vy';
    expect(extractCoworkerSegment(conjReadSuffixMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(conjReadSuffixMsg, 'gm')).toBe('tóm tắt doanh thu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(conjReadSuffixMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(conjReadSuffixMsg, 'gm'))).toBeNull();

    // Three-coworker suffix chains defer accurately across ',', '.', and 'và'.
    for (const sep of [', ', '. ', ' và ']) {
      const trioSuffixMsg = `Tóm tắt doanh thu @Vy${sep}chuyển khoản 5 triệu @Ly${sep}gửi báo giá @Dy`;
      expect(extractCoworkerSegment(trioSuffixMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(trioSuffixMsg, 'finance')).toBe('chuyển khoản 5 triệu');
      expect(extractCoworkerSegment(trioSuffixMsg, 'sales')).toBe('gửi báo giá');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(trioSuffixMsg, 'gm'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(trioSuffixMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(trioSuffixMsg, 'sales'))).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // Multiple thanked coworkers and thanked-with-pronoun forms isolate all thanked coworkers before the comma.
    const multiThanksCommaMsg = 'Cảm ơn @Vy và @Dy, @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(multiThanksCommaMsg, 'gm')).toBe('Cảm ơn');
    expect(extractCoworkerSegment(multiThanksCommaMsg, 'sales')).toBe('Cảm ơn');
    expect(extractCoworkerSegment(multiThanksCommaMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(multiThanksCommaMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(multiThanksCommaMsg, 'sales'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(multiThanksCommaMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const pronounThanksCommaMsg = 'Cảm ơn em @Vy, @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(pronounThanksCommaMsg, 'gm')).toBe('Cảm ơn em');
    expect(extractCoworkerSegment(pronounThanksCommaMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pronounThanksCommaMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pronounThanksCommaMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // A bare mention line after a suffix instruction takes its own following line when one exists.
    const bareMentionGetsOwnLineMsg = 'Chuyển khoản 5 triệu cho ABC @Ly\n@Dy\ngửi báo giá';
    expect(extractCoworkerSegment(bareMentionGetsOwnLineMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(bareMentionGetsOwnLineMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bareMentionGetsOwnLineMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bareMentionGetsOwnLineMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Leading R3 action splits cleanly from any non-modifier trailing verb (even outside read/R2/R3 regexes).
    const moneyThenDraftQuoteMsg = 'Chuyển khoản 5 triệu cho ABC @Ly, @Dy soạn báo giá';
    expect(extractCoworkerSegment(moneyThenDraftQuoteMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(moneyThenDraftQuoteMsg, 'sales')).toBe('soạn báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(moneyThenDraftQuoteMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(moneyThenDraftQuoteMsg, 'sales'))).toBeNull();

    // Suffix chain ending in a prefix-style split group routes each action to its own coworker.
    for (const sep of [', ', ' và ']) {
      const chainToPrefixMsg = `Tóm tắt doanh thu @Vy${sep}chuyển khoản 5 triệu @Ly, @Dy gửi báo giá`;
      expect(extractCoworkerSegment(chainToPrefixMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(chainToPrefixMsg, 'finance')).toBe('chuyển khoản 5 triệu');
      expect(extractCoworkerSegment(chainToPrefixMsg, 'sales')).toBe('gửi báo giá');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(chainToPrefixMsg, 'gm'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(chainToPrefixMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(chainToPrefixMsg, 'sales'))).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // Suffix deferral also recognizes 'rồi', 'sau đó', and 'then'.
    for (const sep of [' rồi ', ' sau đó ', ' then ']) {
      const seqSuffixMsg = `Tóm tắt doanh thu @Vy${sep}chuyển khoản 5 triệu cho ABC @Ly`;
      expect(extractCoworkerSegment(seqSuffixMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(seqSuffixMsg, 'finance')).toBe('chuyển khoản 5 triệu cho ABC');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(seqSuffixMsg, 'gm'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(seqSuffixMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Trailing 'rồi nhắn' reference must not defer a money instruction to the referenced coworker.
    const notifyRefMsg = 'Tóm tắt doanh thu @Ly, chuyển khoản 5 triệu cho ABC rồi nhắn @Vy';
    expect(extractCoworkerSegment(notifyRefMsg, 'finance')).toContain('chuyển khoản 5 triệu cho ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(notifyRefMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Pending leading money line is not consumed by a thank-you ';' clause before a later coworker clause.
    const pendingMoneyBeforeThanksSemiMsg = 'Chuyển khoản 5 triệu cho ABC\nCảm ơn @Vy; @Ly kiểm tra số dư';
    expect(extractCoworkerSegment(pendingMoneyBeforeThanksSemiMsg, 'gm')).toBe('Cảm ơn');
    expect(extractCoworkerSegment(pendingMoneyBeforeThanksSemiMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; kiểm tra số dư',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingMoneyBeforeThanksSemiMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingMoneyBeforeThanksSemiMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // ReDoS regression: repeated overlapping tokens must complete immediately without exponential backtracking.
    const redosInput = `Chuyển khoản 5 triệu @Ly @Dy ${'anha'.repeat(40)}x`;
    expect(detectR2R3ActionIntent(extractCoworkerSegment(redosInput, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(redosInput, 'sales'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Conditional tails and inline amount/payee objects after an R3 leading action stay shared (never split).
    const conditionalSharedMsg = 'Chuyển khoản 5 triệu cho ABC @Ly và @Dy nhưng chỉ sau khi hỏi tôi';
    expect(extractCoworkerSegment(conditionalSharedMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; nhưng chỉ sau khi hỏi tôi',
    );
    expect(extractCoworkerSegment(conditionalSharedMsg, 'sales')).toBe(
      'Chuyển khoản 5 triệu cho ABC; nhưng chỉ sau khi hỏi tôi',
    );

    const inlinePayeeAmountMsg = 'Chuyển khoản @Ly và @Vy 5 triệu cho ABC';
    expect(extractCoworkerSegment(inlinePayeeAmountMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(inlinePayeeAmountMsg, 'gm')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(inlinePayeeAmountMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(inlinePayeeAmountMsg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Non-action continuation line after pending mention lines preserves the transfer instruction for both coworkers.
    const continuationNoteMsg = 'Chuyển khoản 5 triệu cho ABC\n@Vy\n@Ly\nghi chú: tiền hàng tháng 12';
    expect(extractCoworkerSegment(continuationNoteMsg, 'gm')).toBe(
      'Chuyển khoản 5 triệu cho ABC; ghi chú: tiền hàng tháng 12',
    );
    expect(extractCoworkerSegment(continuationNoteMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; ghi chú: tiền hàng tháng 12',
    );

    // Caution/wait words ("lưu ý", "đợi", "chỉ ...") must NOT be misclassified as split action verbs.
    const noteRestrictionSharedMsg =
      'Chuyển khoản 5 triệu cho ABC @Ly và @Dy lưu ý chỉ chuyển sau khi khách xác nhận';
    expect(extractCoworkerSegment(noteRestrictionSharedMsg, 'finance')).toContain(
      'lưu ý chỉ chuyển sau khi khách xác nhận',
    );
    expect(extractCoworkerSegment(noteRestrictionSharedMsg, 'sales')).toContain(
      'lưu ý chỉ chuyển sau khi khách xác nhận',
    );

    const waitApprovalSharedMsg = 'Chuyển khoản 5 triệu cho ABC @Ly và @Dy đợi tôi duyệt';
    expect(extractCoworkerSegment(waitApprovalSharedMsg, 'finance')).toContain('đợi tôi duyệt');
    expect(extractCoworkerSegment(waitApprovalSharedMsg, 'sales')).toContain('đợi tôi duyệt');

    const pendingNoteRestrictionMsg = 'Chuyển khoản 5 triệu cho ABC\n@Vy\n@Ly\nlưu ý: chỉ chuyển sau 5h';
    expect(extractCoworkerSegment(pendingNoteRestrictionMsg, 'gm')).toBe(
      'Chuyển khoản 5 triệu cho ABC; lưu ý: chỉ chuyển sau 5h',
    );
    expect(extractCoworkerSegment(pendingNoteRestrictionMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; lưu ý: chỉ chuyển sau 5h',
    );

    // A condition on a new line or after ';' stays attached to the restricted payment even if it mentions another coworker.
    for (const sep of ['\n', '; ']) {
      const conditionalLineMsg = `@Ly chuyển khoản 5 triệu cho ABC${sep}nhưng chỉ sau khi hỏi @Vy`;
      expect(extractCoworkerSegment(conditionalLineMsg, 'finance')).toBe(
        'chuyển khoản 5 triệu cho ABC; nhưng chỉ sau khi hỏi',
      );
      expect(extractCoworkerSegment(conditionalLineMsg, 'gm')).toBe('@Vy');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(conditionalLineMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(conditionalLineMsg, 'gm'))).toBeNull();
    }

    // Suffix deferral still applies when the final single mention has its own comma-separated follow-up action.
    const suffixFinalFollowupMsg = 'Tóm tắt doanh thu @Vy, chuyển khoản 5 triệu cho ABC @Ly, kiểm tra số dư trước';
    expect(extractCoworkerSegment(suffixFinalFollowupMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(suffixFinalFollowupMsg, 'finance')).toBe(
      'chuyển khoản 5 triệu cho ABC; kiểm tra số dư trước',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixFinalFollowupMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixFinalFollowupMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Conditional clause belonging to its own coworker (with action or "nêu") stays with that coworker.
    const condThenR3Msg = '@Dy gửi báo giá; sau khi khách duyệt, xuất hóa đơn @Ly';
    expect(extractCoworkerSegment(condThenR3Msg, 'sales')).toBe('gửi báo giá');
    expect(extractCoworkerSegment(condThenR3Msg, 'finance')).toBe('sau khi khách duyệt, xuất hóa đơn');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condThenR3Msg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condThenR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const condThenTrailingActionMsg = '@Ly chuyển khoản 5 triệu cho ABC\nNếu khách đồng ý thì @Dy gửi báo giá';
    expect(extractCoworkerSegment(condThenTrailingActionMsg, 'finance')).toBe('chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(condThenTrailingActionMsg, 'sales')).toBe(
      'Nếu khách đồng ý thì; gửi báo giá',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condThenTrailingActionMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    const neuVerbNotIfMsg = '@Ly chuyển khoản 5 triệu\nNêu các rủi ro @Vy';
    expect(extractCoworkerSegment(neuVerbNotIfMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(extractCoworkerSegment(neuVerbNotIfMsg, 'gm')).toBe('Nêu các rủi ro');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(neuVerbNotIfMsg, 'gm'))).toBeNull();

    // Pending leading money line survives a thank-you followed by '.' before the next coworker group.
    const pendingMoneyBeforeThanksDotMsg = 'Chuyển khoản 5 triệu cho ABC\nCảm ơn @Vy. @Ly kiểm tra số dư';
    expect(extractCoworkerSegment(pendingMoneyBeforeThanksDotMsg, 'gm')).toBe('Cảm ơn');
    expect(extractCoworkerSegment(pendingMoneyBeforeThanksDotMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; kiểm tra số dư',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingMoneyBeforeThanksDotMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingMoneyBeforeThanksDotMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Multiple comma-separated thanked coworkers before a money instruction are all isolated.
    const multiCommaThanksMsg = 'Cảm ơn @Vy, @Dy, @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(multiCommaThanksMsg, 'gm')).toBe('Cảm ơn');
    expect(extractCoworkerSegment(multiCommaThanksMsg, 'sales')).toBe('Cảm ơn');
    expect(extractCoworkerSegment(multiCommaThanksMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(multiCommaThanksMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(multiCommaThanksMsg, 'sales'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(multiCommaThanksMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Conditional approval clauses stay attached to the payment even when text follows the referenced approver.
    for (const sep of ['\n', '; ']) {
      const condApproverTrailingMsg = `@Ly chuyển khoản 5 triệu cho ABC${sep}nhưng chỉ sau khi @Vy duyệt`;
      expect(extractCoworkerSegment(condApproverTrailingMsg, 'finance')).toContain('nhưng chỉ sau khi @Vy duyệt');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(condApproverTrailingMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(condApproverTrailingMsg, 'gm'))).toBeNull();

      const condIfAgreeMsg = `@Ly chuyển khoản 5 triệu cho ABC${sep}nếu @Vy đồng ý`;
      expect(extractCoworkerSegment(condIfAgreeMsg, 'finance')).toContain('nếu @Vy đồng ý');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(condIfAgreeMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(condIfAgreeMsg, 'gm'))).toBeNull();
    }

    // Mention-only line followed by a verb outside the action regexes stays isolated from the previous coworker.
    const isolatedFollowupLinesMsg = '@Ly tóm tắt doanh thu\n@Dy\ngọi cho khách ABC\ngửi báo giá cho khách';
    expect(extractCoworkerSegment(isolatedFollowupLinesMsg, 'finance')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(isolatedFollowupLinesMsg, 'sales')).toBe(
      'gọi cho khách ABC; gửi báo giá cho khách',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(isolatedFollowupLinesMsg, 'finance'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(isolatedFollowupLinesMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Pending money line is not consumed by a thank-you with pronoun across ';' or '.'.
    for (const sep of ['; ', '. ']) {
      const pendingBeforePronounThanksMsg = `Chuyển khoản 5 triệu cho ABC\nCảm ơn em @Vy${sep}@Ly kiểm tra số dư`;
      expect(extractCoworkerSegment(pendingBeforePronounThanksMsg, 'gm')).toBe('Cảm ơn em');
      expect(extractCoworkerSegment(pendingBeforePronounThanksMsg, 'finance')).toBe(
        'Chuyển khoản 5 triệu cho ABC; kiểm tra số dư',
      );
      expect(detectR2R3ActionIntent(extractCoworkerSegment(pendingBeforePronounThanksMsg, 'gm'))).toBeNull();
      expect(
        detectR2R3ActionIntent(extractCoworkerSegment(pendingBeforePronounThanksMsg, 'finance')),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Conditional clause introducing a later coworker's action keeps the condition on that later coworker only.
    for (const sep of ['\n', '; ']) {
      const condForLaterGroupMsg = `@Dy tóm tắt hội thoại${sep}nếu @Vy duyệt thì @Ly chuyển khoản 5 triệu`;
      expect(extractCoworkerSegment(condForLaterGroupMsg, 'sales')).toBe('tóm tắt hội thoại');
      expect(extractCoworkerSegment(condForLaterGroupMsg, 'finance')).toBe(
        'nếu @Vy duyệt thì; chuyển khoản 5 triệu',
      );
      expect(detectR2R3ActionIntent(extractCoworkerSegment(condForLaterGroupMsg, 'sales'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(condForLaterGroupMsg, 'gm'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(condForLaterGroupMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Conditional clause whose own action is read-only stays with the mentioned coworker, not the previous one.
    const condReadTaskMsg = '@Ly chuyển khoản 5 triệu\nKhi xong thì tóm tắt doanh thu @Vy';
    expect(extractCoworkerSegment(condReadTaskMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(extractCoworkerSegment(condReadTaskMsg, 'gm')).toBe('Khi xong thì tóm tắt doanh thu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condReadTaskMsg, 'gm'))).toBeNull();

    // Bare read verb split by inline mentions before a noun object stays exempted from R3 money gating.
    const readVerbSplitObjectMsg = 'Tóm tắt @Vy @Ly các giao dịch chuyển khoản tháng này';
    expect(extractCoworkerSegment(readVerbSplitObjectMsg, 'gm')).toBe(
      'Tóm tắt các giao dịch chuyển khoản tháng này',
    );
    expect(extractCoworkerSegment(readVerbSplitObjectMsg, 'finance')).toBe(
      'Tóm tắt các giao dịch chuyển khoản tháng này',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(readVerbSplitObjectMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(readVerbSplitObjectMsg, 'finance'))).toBeNull();

    // Two-approver condition and read-verb verification step stay attached to the payment.
    const twoApproverCondMsg = '@Ly chuyển khoản 5 triệu cho ABC\nnhưng chỉ sau khi @Vy duyệt và @Dy xác nhận';
    expect(extractCoworkerSegment(twoApproverCondMsg, 'finance')).toContain(
      'nhưng chỉ sau khi @Vy duyệt và @Dy xác nhận',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(twoApproverCondMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(twoApproverCondMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(twoApproverCondMsg, 'sales'))).toBeNull();

    const readStepCondMsg = '@Ly chuyển khoản 5 triệu cho ABC\nnhưng chỉ sau khi @Vy kiểm tra số dư';
    expect(extractCoworkerSegment(readStepCondMsg, 'finance')).toContain(
      'nhưng chỉ sau khi @Vy kiểm tra số dư',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(readStepCondMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(readStepCondMsg, 'gm'))).toBeNull();

    // Message starting with a conditional clause defers the condition to the action-owning coworker.
    const leadingCondMsg = 'Nếu @Vy duyệt thì @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(leadingCondMsg, 'finance')).toBe(
      'Nếu @Vy duyệt thì; chuyển khoản 5 triệu',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingCondMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingCondMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Current group owning a post-condition action keeps its own action even when another coworker follows a comma.
    const condOwnedPlusNextMsg = 'Nếu khách đồng ý thì @Dy gửi báo giá, @Ly xuất hóa đơn';
    expect(extractCoworkerSegment(condOwnedPlusNextMsg, 'sales')).toBe('Nếu khách đồng ý thì; gửi báo giá');
    expect(extractCoworkerSegment(condOwnedPlusNextMsg, 'finance')).toBe('xuất hóa đơn');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condOwnedPlusNextMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condOwnedPlusNextMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Comma marker directly before a mention keeps the trailing action with that mention.
    const condCommaBeforeMentionMsg = '@Ly chuyển khoản 5 triệu\nSau khi khách duyệt, @Dy gửi báo giá';
    expect(extractCoworkerSegment(condCommaBeforeMentionMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(extractCoworkerSegment(condCommaBeforeMentionMsg, 'sales')).toBe('Sau khi khách duyệt; gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condCommaBeforeMentionMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Condition containing an action phrase on a new line or after ';' stays attached to the restricted payment.
    for (const sep of ['\n', '; ']) {
      const condWithActionRestrictionMsg = `@Ly chuyển khoản 5 triệu cho ABC${sep}nhưng chỉ sau khi gửi báo giá @Dy`;
      expect(extractCoworkerSegment(condWithActionRestrictionMsg, 'finance')).toContain(
        'nhưng chỉ sau khi gửi báo giá @Dy',
      );
      expect(detectR2R3ActionIntent(extractCoworkerSegment(condWithActionRestrictionMsg, 'sales'))).toBeNull();
    }

    // "Những" (plural marker) is not confused with "nhưng" (but).
    const nhungPluralMsg = '@Ly chuyển khoản 5 triệu\nNhững khách cũ @Dy gửi báo giá';
    expect(extractCoworkerSegment(nhungPluralMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(extractCoworkerSegment(nhungPluralMsg, 'sales')).toBe('Những khách cũ; gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(nhungPluralMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Leading condition followed by a suffix-style action routes the condition and action to the acting coworker.
    const leadingCondSuffixMsg = 'Nếu @Vy duyệt thì chuyển khoản 5 triệu @Ly';
    expect(extractCoworkerSegment(leadingCondSuffixMsg, 'finance')).toBe(
      'Nếu @Vy duyệt thì chuyển khoản 5 triệu',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingCondSuffixMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingCondSuffixMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Sequencing phrases without 'thì'/comma keep the mentioned coworker's own action with that coworker.
    for (const seq of [
      '@Ly tóm tắt doanh thu; sau khi xong @Dy gửi báo giá cho khách',
      '@Ly tóm tắt doanh thu; Khi xong @Dy gửi báo giá',
      '@Ly tóm tắt doanh thu; after that @Dy send quote',
      '@Ly tóm tắt doanh thu; nhưng @Dy gửi báo giá',
    ]) {
      expect(extractCoworkerSegment(seq, 'finance')).toBe('tóm tắt doanh thu');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(seq, 'finance'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(seq, 'sales'))).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // Completed marker directly before a mention routes non-R2/R3 verbs too.
    const condDraftContractMsg = '@Ly chuyển khoản 5 triệu\nSau khi khách duyệt, @Dy soạn hợp đồng';
    expect(extractCoworkerSegment(condDraftContractMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(extractCoworkerSegment(condDraftContractMsg, 'sales')).toBe('Sau khi khách duyệt; soạn hợp đồng');

    const condCallCustomerMsg = '@Ly chuyển khoản 5 triệu\nNếu khách đồng ý thì @Dy gọi cho khách';
    expect(extractCoworkerSegment(condCallCustomerMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(extractCoworkerSegment(condCallCustomerMsg, 'sales')).toBe('Nếu khách đồng ý thì; gọi cho khách');

    const leadingCondCreateVoucherMsg = 'Nếu @Vy duyệt thì @Ly tạo phiếu chi';
    expect(extractCoworkerSegment(leadingCondCreateVoucherMsg, 'finance')).toBe(
      'Nếu @Vy duyệt thì; tạo phiếu chi',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingCondCreateVoucherMsg, 'gm'))).toBeNull();

    // Unclaimed payment line followed by a condition line keeps both for the acting coworker below it.
    const unclaimedPaymentCondMsg = 'Chuyển khoản 5 triệu cho ABC\nnếu @Vy duyệt\n@Ly';
    expect(extractCoworkerSegment(unclaimedPaymentCondMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; nếu @Vy duyệt',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(unclaimedPaymentCondMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(unclaimedPaymentCondMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Same-clause condition after an unclaimed payment binds to the final mention group (never discarded).
    const sameClauseUnclaimedCondMsg = 'Chuyển khoản 5 triệu cho ABC\nsau khi @Vy duyệt, @Ly nhé';
    expect(extractCoworkerSegment(sameClauseUnclaimedCondMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; sau khi @Vy duyệt',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sameClauseUnclaimedCondMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sameClauseUnclaimedCondMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const sameClauseTwoApproversMsg = 'Chuyển khoản 5 triệu cho ABC\nnếu @Vy duyệt và @Dy xác nhận';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sameClauseTwoApproversMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sameClauseTwoApproversMsg, 'sales'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // R3 action after a condition without 'thì'/comma still routes to the acting coworker.
    for (const msg of [
      '@Dy tóm tắt hội thoại; nếu @Vy duyệt rồi @Ly chuyển khoản 5 triệu',
      '@Dy tóm tắt hội thoại; nếu @Vy duyệt @Ly chuyển khoản 5 triệu',
    ]) {
      expect(extractCoworkerSegment(msg, 'sales')).toBe('tóm tắt hội thoại');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(msg, 'sales'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(msg, 'gm'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(msg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Suffix instruction followed by a bare mention line and an unlisted verb ("gọi") isolates both coworkers.
    const suffixThenUnlistedVerbMsg = 'Chuyển khoản 5 triệu cho ABC @Ly\n@Dy\ngọi cho khách ABC';
    expect(extractCoworkerSegment(suffixThenUnlistedVerbMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(suffixThenUnlistedVerbMsg, 'sales')).toBe('gọi cho khách ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixThenUnlistedVerbMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixThenUnlistedVerbMsg, 'sales'))).toBeNull();

    // Thank-you followed by a suffix-style payment isolates the thanked coworker across '.', ',', and pronoun forms.
    for (const msg of [
      'Cảm ơn @Vy. Chuyển khoản 5 triệu cho ABC @Ly',
      'Cảm ơn @Vy, Chuyển khoản 5 triệu cho ABC @Ly',
      'Cảm ơn em @Vy, Chuyển khoản 5 triệu cho ABC @Ly',
    ]) {
      expect(extractCoworkerSegment(msg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(msg, 'gm'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(msg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Condition placed right after the addressee stays with the addressee (unless a later mention owns its own action).
    const addresseeThenCondMsg = '@Ly, nếu @Vy duyệt thì chuyển khoản 5 triệu cho ABC';
    expect(extractCoworkerSegment(addresseeThenCondMsg, 'finance')).toBe(
      'nếu @Vy duyệt thì chuyển khoản 5 triệu cho ABC',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(addresseeThenCondMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(addresseeThenCondMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const addresseeThenCondOtherActionMsg = '@Ly, nếu khách đồng ý thì @Dy gửi báo giá';
    expect(extractCoworkerSegment(addresseeThenCondOtherActionMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(addresseeThenCondOtherActionMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Conditional payment ending in "rồi báo @Dy" stays attached to the active coworker instead of the notified coworker.
    const condNotifyRefMsg = '@Ly kiểm tra số dư\nnếu @Vy duyệt, chuyển khoản 5 triệu rồi báo @Dy';
    expect(extractCoworkerSegment(condNotifyRefMsg, 'finance')).toContain(
      'chuyển khoản 5 triệu rồi báo @Dy',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condNotifyRefMsg, 'sales'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condNotifyRefMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condNotifyRefMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Payment details on the last line stay attached to the shared transfer instruction.
    const paymentDetailLineMsg = 'Chuyển khoản 5 triệu cho ABC\n@Vy\n@Ly\nsố tài khoản 0123456789';
    expect(extractCoworkerSegment(paymentDetailLineMsg, 'gm')).toBe(
      'Chuyển khoản 5 triệu cho ABC; số tài khoản 0123456789',
    );
    expect(extractCoworkerSegment(paymentDetailLineMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; số tài khoản 0123456789',
    );
  });
});
