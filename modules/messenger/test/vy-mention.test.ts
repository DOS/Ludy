// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  detectCoworkerMentions,
  detectR2R3ActionIntent,
  extractCoworkerPrompt,
  extractCoworkerSegment,
  extractCoworkerSegmentInfo,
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

    // Repeated coworker across separate groups preserves clause boundaries for R2/R3 gating.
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

    // Leading instruction before the first mention group stays attached across punctuation, particles, and ';'/newline.
    for (const msg of [
      'Chuyển khoản 5 triệu cho ABC @Vy @Ly.',
      'Chuyển khoản 5 triệu cho ABC @Vy @Ly nhé',
    ]) {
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

    for (const sep of ['; ', '\n', ', ', ' và ']) {
      const leadingThenOtherMsg = `Chuyển khoản 5 triệu cho ABC @Ly${sep}@Dy gửi báo giá`;
      expect(extractCoworkerSegment(leadingThenOtherMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(extractCoworkerSegment(leadingThenOtherMsg, 'sales')).toBe('gửi báo giá');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingThenOtherMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingThenOtherMsg, 'sales'))).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // Inline verb-object R2/R3 and bare read-verb noun-object phrases stay properly classified.
    const splitR2Msg = 'Gửi @Dy @Vy báo giá cho khách ABC';
    expect(extractCoworkerSegment(splitR2Msg, 'sales')).toBe('Gửi báo giá cho khách ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(splitR2Msg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    const splitReadMsg = 'Tóm tắt @Vy @Ly các giao dịch chuyển khoản tháng này';
    expect(extractCoworkerSegment(splitReadMsg, 'gm')).toBe('Tóm tắt các giao dịch chuyển khoản tháng này');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(splitReadMsg, 'gm'))).toBeNull();

    // Greetings and prefaces stay shared with all adjacent mentions.
    const greetingMsg = 'Chào @Vy và @Ly, tóm tắt doanh thu tuần này';
    expect(extractCoworkerSegment(greetingMsg, 'gm')).toBe('Chào; tóm tắt doanh thu tuần này');
    expect(extractCoworkerSegment(greetingMsg, 'finance')).toBe('Chào; tóm tắt doanh thu tuần này');

    const prefaceMoneyMsg = 'Nhờ @Ly và @Dy chuyển khoản 5 triệu cho ABC';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(prefaceMoneyMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(prefaceMoneyMsg, 'sales'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Fenced code indentation is preserved verbatim.
    const codeMsg = '@Vy xem đoạn code:\n```python\ndef f():\n    return 1\n```\n@Dy gửi báo giá';
    expect(extractCoworkerSegment(codeMsg, 'gm')).toContain('    return 1');
    expect(extractCoworkerSegment(codeMsg, 'sales')).toBe('gửi báo giá');

    // Trailing punctuation-only or particle-only bare mentions do not inherit another coworker's R3 action.
    const bareDotMsg = '@Ly chuyển khoản 5 triệu cho @Dy.';
    expect(extractCoworkerSegment(bareDotMsg, 'sales')).toBe('.');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bareDotMsg, 'sales'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bareDotMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const bareParticleMsg = '@Ly chuyển khoản 5 triệu; @Vy nhé';
    expect(extractCoworkerSegment(bareParticleMsg, 'gm')).toBe('nhé');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bareParticleMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bareParticleMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Greeting followed by mentions on separate lines keeps the shared instruction for every coworker.
    const greetingMultilineMsg = 'Chào team\n@Vy\n@Ly\ntóm tắt doanh thu';
    expect(extractCoworkerSegment(greetingMultilineMsg, 'gm')).toBe('Chào team; tóm tắt doanh thu');
    expect(extractCoworkerSegment(greetingMultilineMsg, 'finance')).toBe('Chào team; tóm tắt doanh thu');

    // Leading R3 action splits cleanly from unlisted verbs (', ' and ' và ') and adjacent target pairs.
    for (const sep of [', ', ' và ']) {
      const unlistedVerbMsg = `Chuyển khoản 5 triệu cho ABC @Ly${sep}@Dy cập nhật CRM`;
      expect(extractCoworkerSegment(unlistedVerbMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(extractCoworkerSegment(unlistedVerbMsg, 'sales')).toBe('cập nhật CRM');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedVerbMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedVerbMsg, 'sales'))).toBeNull();
    }

    const leadingThenPairMsg = 'Chuyển khoản 5 triệu cho ABC @Ly, @Dy @Uy gửi báo giá';
    expect(extractCoworkerSegment(leadingThenPairMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(leadingThenPairMsg, 'sales')).toBe('gửi báo giá');
    expect(extractCoworkerSegment(leadingThenPairMsg, 'marketing')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(leadingThenPairMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Bare mention without trailing punctuation still stays isolated from another coworker's R3 action.
    const bareNoPunctMsg = '@Ly chuyển khoản 5 triệu cho @Dy';
    expect(extractCoworkerSegment(bareNoPunctMsg, 'sales')).toBe('@Dy');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bareNoPunctMsg, 'sales'))).toBeNull();

    // Leading instruction followed by bare mention lines ending in a particle stays shared.
    const leadingListWithParticleMsg = 'Tóm tắt doanh thu\n@Vy\n@Ly nhé';
    expect(extractCoworkerSegment(leadingListWithParticleMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(leadingListWithParticleMsg, 'finance')).toBe('Tóm tắt doanh thu');

    // Vietnamese verbs sharing ASCII skeletons with continuation words ("tư vấn", "chi tiền", "gặp khách") still split cleanly.
    const consultMsg = 'Chuyển khoản 5 triệu cho ABC @Ly, @Dy tư vấn khách XYZ';
    expect(extractCoworkerSegment(consultMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(consultMsg, 'sales')).toBe('tư vấn khách XYZ');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(consultMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(consultMsg, 'sales'))).toBeNull();

    const paySupplierMsg = 'Gửi báo giá cho ABC @Dy, @Ly chi tiền cho NCC';
    expect(extractCoworkerSegment(paySupplierMsg, 'sales')).toBe('Gửi báo giá cho ABC');
    expect(extractCoworkerSegment(paySupplierMsg, 'finance')).toBe('chi tiền cho NCC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(paySupplierMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(paySupplierMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const meetClientMsg = 'Chuyển khoản 5 triệu cho ABC @Ly, @Dy gặp khách ABC';
    expect(extractCoworkerSegment(meetClientMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(meetClientMsg, 'sales')).toBe('gặp khách ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(meetClientMsg, 'sales'))).toBeNull();

    // Suffix-style instructions separated by ';', newline, ',', or '.' bind to their own coworker (including 3+ chains).
    for (const sep of ['; ', '\n', ', ', '. ']) {
      const suffixMsg = `Tóm tắt doanh thu @Vy${sep}chuyển khoản 5 triệu @Ly`;
      expect(extractCoworkerSegment(suffixMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(suffixMsg, 'finance')).toBe('chuyển khoản 5 triệu');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixMsg, 'gm'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    const trioSuffixMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly; gửi báo giá @Dy';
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

    // Greeting/preface before a newline R3 clause must NOT defer the transfer to a later cc'd coworker.
    for (const preface of ['Chào', 'Nhờ']) {
      const greetingThenR3CcMsg = `${preface} @Ly\nchuyển khoản 5 triệu cho ABC, cc @Vy`;
      expect(extractCoworkerSegment(greetingThenR3CcMsg, 'finance')).toContain('chuyển khoản 5 triệu cho ABC');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(greetingThenR3CcMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Unlisted leading verb separated by ';' splits cleanly from a following R3 action.
    const unlistedLeadingVerbMsg = 'Cập nhật CRM @Dy; @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(unlistedLeadingVerbMsg, 'sales')).toBe('Cập nhật CRM');
    expect(extractCoworkerSegment(unlistedLeadingVerbMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedLeadingVerbMsg, 'sales'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedLeadingVerbMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Bare read verb split from any non-imperative object (even without "các") stays read-only.
    const bareReadNoDeterminerMsg = 'Tóm tắt @Vy @Ly giao dịch chuyển khoản tháng này';
    expect(extractCoworkerSegment(bareReadNoDeterminerMsg, 'gm')).toBe(
      'Tóm tắt giao dịch chuyển khoản tháng này',
    );
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bareReadNoDeterminerMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(bareReadNoDeterminerMsg, 'gm').classificationText)).toBeNull();

    // Greeting/preface before a substantive instruction still splits cleanly.
    for (const msg of [
      'Nhờ chuyển khoản 5 triệu cho ABC @Ly; @Dy gửi báo giá',
      'Chào team, chuyển khoản 5 triệu cho ABC @Ly; @Dy gửi báo giá',
    ]) {
      expect(detectR2R3ActionIntent(extractCoworkerSegment(msg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(extractCoworkerSegment(msg, 'sales')).toBe('gửi báo giá');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(msg, 'sales'))).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // Suffix chain ending in a prefix clause or closing remark routes each clause to its own coworker.
    const suffixThenPrefixMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly; @Dy gửi báo giá';
    expect(extractCoworkerSegment(suffixThenPrefixMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(suffixThenPrefixMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(extractCoworkerSegment(suffixThenPrefixMsg, 'sales')).toBe('gửi báo giá');

    const suffixThenClosingMsg = 'Tóm tắt doanh thu @Vy\nchuyển khoản 5 triệu @Ly\nCảm ơn';
    expect(extractCoworkerSegment(suffixThenClosingMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(suffixThenClosingMsg, 'finance')).toBe('chuyển khoản 5 triệu; Cảm ơn');

    // Bare read verb followed by a comma/polite lead-in before an imperative stays gated as R3.
    const commaPoliteR3Msg = 'Kiểm tra @Ly, giúp anh chuyển khoản 5 triệu cho ABC; @Dy gửi báo giá';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(commaPoliteR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(extractCoworkerSegment(commaPoliteR3Msg, 'sales')).toBe('gửi báo giá');

    // Unlisted verb in suffix style defers across ';' to the next coworker.
    const unlistedSuffixMsg = 'Cập nhật CRM @Dy; chuyển khoản 5 triệu @Ly';
    expect(extractCoworkerSegment(unlistedSuffixMsg, 'sales')).toBe('Cập nhật CRM');
    expect(extractCoworkerSegment(unlistedSuffixMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedSuffixMsg, 'sales'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedSuffixMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Real leading instruction followed by a cc/recipient mention must NOT defer the transfer to the cc target.
    for (const sep of [', ', '\n']) {
      const ccTransferMsg = `Kiểm tra số dư @Ly${sep}chuyển khoản 5 triệu cho ABC, cc @Vy`;
      expect(detectR2R3ActionIntent(extractCoworkerSegment(ccTransferMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(ccTransferMsg, 'gm'))).toBeNull();
    }

    // Suffix chain separated by commas ending in a prefix clause routes each action accurately.
    for (const sep of ['; ', '\n', ', ']) {
      const chainPrefixMsg = `Tóm tắt doanh thu @Vy${sep}chuyển khoản 5 triệu @Ly, @Dy gửi báo giá`;
      expect(extractCoworkerSegment(chainPrefixMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(chainPrefixMsg, 'finance')).toBe('chuyển khoản 5 triệu');
      expect(extractCoworkerSegment(chainPrefixMsg, 'sales')).toBe('gửi báo giá');
    }

    // "Nhờ chi tiền..." preserves the payment verb "chi" (must not be stripped as pronoun "chị").
    const payVerbWithPrefaceMsg = 'Nhờ chi tiền cho NCC @Ly, @Dy gửi báo giá';
    expect(extractCoworkerSegment(payVerbWithPrefaceMsg, 'finance')).toBe('Nhờ chi tiền cho NCC');
    expect(extractCoworkerSegment(payVerbWithPrefaceMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(payVerbWithPrefaceMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(payVerbWithPrefaceMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Non-noun trailing R3 clause after a bare read verb stays gated as R3 (never space-joined into exemption).
    const immediateTransferMsg = 'Kiểm tra @Ly lập tức chuyển khoản 5 triệu cho ABC; @Dy gửi báo giá';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(immediateTransferMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Unlisted leading verb separated by ',' splits cleanly from a following R3 action.
    const unlistedLeadingCommaMsg = 'Cập nhật CRM @Dy, @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(unlistedLeadingCommaMsg, 'sales')).toBe('Cập nhật CRM');
    expect(extractCoworkerSegment(unlistedLeadingCommaMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedLeadingCommaMsg, 'sales'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedLeadingCommaMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Reporting/thank-you endings (including with pronouns like "em"/"chị") after a transfer must NOT defer it.
    for (const sep of [', ', '\n']) {
      for (const tail of [
        'rồi báo cáo @Vy',
        'rồi báo lại @Vy',
        'rồi báo cáo lại @Vy',
        'rồi báo cáo chị @Vy',
        'rồi báo cho em @Vy',
        'báo chị @Vy',
        ', cảm ơn @Vy',
      ]) {
        const informTransferMsg = `Kiểm tra số dư @Ly${sep}chuyển khoản 5 triệu cho ABC ${tail}`;
        expect(detectR2R3ActionIntent(extractCoworkerSegment(informTransferMsg, 'finance'))).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
        expect(detectR2R3ActionIntent(extractCoworkerSegment(informTransferMsg, 'gm'))).toBeNull();
      }
    }

    const recipientPronounMsg = 'Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho em @Dy';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(recipientPronounMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(recipientPronounMsg, 'sales'))).toBeNull();

    // Sequencing phrase "sau đó" is not treated as a continuation tail of the preceding R3 action.
    for (const sep of [', ', ' và ']) {
      const seqAfterTransferMsg = `Chuyển khoản 5 triệu cho ABC @Ly${sep}@Dy sau đó cập nhật CRM`;
      expect(extractCoworkerSegment(seqAfterTransferMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(extractCoworkerSegment(seqAfterTransferMsg, 'sales')).toBe('sau đó cập nhật CRM');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(seqAfterTransferMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(seqAfterTransferMsg, 'sales'))).toBeNull();
    }

    // Single-clause greetings followed by mentions on separate lines keep the shared request for every coworker.
    for (const greeting of ['Chào buổi sáng', 'Chào cả nhà', 'Good morning']) {
      const greetingMsg = `${greeting}\n@Vy\n@Ly\ntóm tắt doanh thu`;
      expect(extractCoworkerSegment(greetingMsg, 'gm')).toBe(`${greeting}; tóm tắt doanh thu`);
      expect(extractCoworkerSegment(greetingMsg, 'finance')).toBe(`${greeting}; tóm tắt doanh thu`);
    }

    // Trailing continuation words ("ngay") at end-of-message or mid-chain still route suffix chains accurately.
    const suffixFinalModMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly ngay';
    expect(extractCoworkerSegment(suffixFinalModMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(suffixFinalModMsg, 'finance')).toBe('chuyển khoản 5 triệu; ngay');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixFinalModMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixFinalModMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const suffixMidModMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly ngay; gửi báo giá @Dy';
    expect(extractCoworkerSegment(suffixMidModMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(suffixMidModMsg, 'finance')).toBe('chuyển khoản 5 triệu; ngay');
    expect(extractCoworkerSegment(suffixMidModMsg, 'sales')).toBe('gửi báo giá');

    // Comma suffix after an unlisted verb defers an R3 transfer to the next coworker.
    const unlistedCommaSuffixMsg = 'Cập nhật CRM @Dy, chuyển khoản 5 triệu @Ly';
    expect(extractCoworkerSegment(unlistedCommaSuffixMsg, 'sales')).toBe('Cập nhật CRM');
    expect(extractCoworkerSegment(unlistedCommaSuffixMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedCommaSuffixMsg, 'sales'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedCommaSuffixMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Conditional transfer starting with a noun ("số dư đủ thì chuyển khoản...") stays gated as R3.
    const condReadNounR3Msg = 'Kiểm tra @Ly số dư đủ thì chuyển khoản 5 triệu cho ABC; @Dy gửi báo giá';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(condReadNounR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(extractCoworkerSegment(condReadNounR3Msg, 'sales')).toBe('gửi báo giá');

    // Formatted amounts and payment-note tails still defer accurately in suffix style.
    for (const amount of ['5.000.000đ', '5,000,000']) {
      const formattedAmountMsg = `Tóm tắt doanh thu @Vy; chuyển khoản ${amount} cho ABC @Ly`;
      expect(extractCoworkerSegment(formattedAmountMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(formattedAmountMsg, 'finance')).toBe(`chuyển khoản ${amount} cho ABC`);
      expect(detectR2R3ActionIntent(extractCoworkerSegment(formattedAmountMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    const paymentNoteSuffixMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu cho ABC, nội dung tiền hàng @Ly';
    expect(extractCoworkerSegment(paymentNoteSuffixMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(paymentNoteSuffixMsg, 'finance')).toBe(
      'chuyển khoản 5 triệu cho ABC, nội dung tiền hàng',
    );

    // Polite tail with pronoun after the last mention still routes suffix instructions accurately.
    const politePronounTailMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly nhé em';
    expect(extractCoworkerSegment(politePronounTailMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(politePronounTailMsg, 'finance')).toBe('chuyển khoản 5 triệu; nhé em');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(politePronounTailMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(politePronounTailMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Possessive/source preposition before the last mention keeps the R3 clause with the acting coworker.
    const possessiveTargetMsg = 'Kiểm tra số dư @Ly, thanh toán hóa đơn của @Dy';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(possessiveTargetMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(possessiveTargetMsg, 'sales'))).toBeNull();

    // Non-modifier tails starting with "vào", "nếu", "qua", "cho" still split cleanly after an explicit comma.
    for (const tail of [
      'vào CRM cập nhật khách ABC',
      'nếu khách hỏi thì cập nhật CRM',
      'qua gặp khách',
      'cho khách xem hợp đồng',
    ]) {
      const separateTaskMsg = `Chuyển khoản 5 triệu cho ABC @Ly, @Dy ${tail}`;
      expect(extractCoworkerSegment(separateTaskMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(extractCoworkerSegment(separateTaskMsg, 'sales')).toBe(tail);
      expect(detectR2R3ActionIntent(extractCoworkerSegment(separateTaskMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(separateTaskMsg, 'sales'))).toBeNull();
    }

    // Vocatives and heading lines ending in ':' keep the shared instruction for every coworker.
    for (const heading of ['Mọi người ơi', 'Team ơi', 'Việc hôm nay:']) {
      const headingMsg = `${heading}\n@Vy\n@Ly\ntóm tắt doanh thu`;
      expect(extractCoworkerSegment(headingMsg, 'gm')).toContain('tóm tắt doanh thu');
      expect(extractCoworkerSegment(headingMsg, 'finance')).toContain('tóm tắt doanh thu');
    }

    // Multi-word time modifier ("trong hôm nay") at the end of a suffix chain still routes accurately.
    const timeModSuffixMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly trong hôm nay';
    expect(extractCoworkerSegment(timeModSuffixMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(timeModSuffixMsg, 'finance')).toBe('chuyển khoản 5 triệu; trong hôm nay');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(timeModSuffixMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(timeModSuffixMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Separate task starting with "chờ" (not an approval wait) still splits cleanly from an R3 transfer.
    const waitTaskSplitMsg = 'Chuyển khoản 5 triệu cho ABC @Ly, @Dy chờ khách phản hồi';
    expect(extractCoworkerSegment(waitTaskSplitMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(waitTaskSplitMsg, 'sales')).toBe('chờ khách phản hồi');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(waitTaskSplitMsg, 'sales'))).toBeNull();

    // Non-comma separators ('&', '-', plain space) also split when both sides are independent actions.
    for (const sep of [' & ', ' - ', ' ']) {
      const altSepMsg = `Chuyển khoản 5 triệu cho ABC @Ly${sep}@Dy gửi báo giá`;
      expect(extractCoworkerSegment(altSepMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
      expect(extractCoworkerSegment(altSepMsg, 'sales')).toBe('gửi báo giá');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(altSepMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(altSepMsg, 'sales'))).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // Context line above stacked mentions stays shared with every coworker in the run.
    for (const [msg, expected] of [
      ['Doanh thu tuần này giảm.\n@Vy\n@Ly\nphân tích nguyên nhân', 'phân tích nguyên nhân'],
      ['Chào cả nhà, hôm nay có việc\n@Vy\n@Ly\ntóm tắt doanh thu', 'tóm tắt doanh thu'],
    ] as const) {
      expect(extractCoworkerSegment(msg, 'gm')).toContain(expected);
      expect(extractCoworkerSegment(msg, 'finance')).toContain(expected);
    }

    // Fail closed on sequencing connectors followed by unlisted notify/handoff verbs ("nhắc", "tag", "bàn giao").
    for (const tail of ['rồi nhắc @Dy', 'rồi tag @Dy', 'rồi bàn giao @Dy']) {
      const seqHandoffMsg = `Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho ABC ${tail}`;
      expect(detectR2R3ActionIntent(extractCoworkerSegment(seqHandoffMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(seqHandoffMsg, 'sales'))).toBeNull();
    }

    // Short tail ("nhé" / "ngay") on the first suffix mention or mid-chain still defers accurately.
    for (const tail of ['nhé', 'ngay']) {
      const firstSuffixTailMsg = `Tóm tắt doanh thu @Vy ${tail}; chuyển khoản 5 triệu @Ly`;
      expect(extractCoworkerSegment(firstSuffixTailMsg, 'gm')).toBe(`Tóm tắt doanh thu; ${tail}`);
      expect(extractCoworkerSegment(firstSuffixTailMsg, 'finance')).toBe('chuyển khoản 5 triệu');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(firstSuffixTailMsg, 'gm'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(firstSuffixTailMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    const midChainPoliteMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly nhé; gửi báo giá @Dy';
    expect(extractCoworkerSegment(midChainPoliteMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(midChainPoliteMsg, 'finance')).toBe('chuyển khoản 5 triệu; nhé');
    expect(extractCoworkerSegment(midChainPoliteMsg, 'sales')).toBe('gửi báo giá');

    // Same-line context sentence ending in '.' keeps shared R2/R3 instructions on every coworker.
    const sameLineContextR3Msg = 'Hóa đơn ABC đến hạn hôm nay. @Ly và @Vy chuyển khoản 5 triệu';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sameLineContextR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sameLineContextR3Msg, 'gm'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const sameLineContextR2Msg = 'Khách ABC đã ký hợp đồng. @Ly và @Dy gửi email cảm ơn';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sameLineContextR2Msg, 'finance'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sameLineContextR2Msg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Noun conjunction ("cho An và Bình") still defers as part of the transfer instruction.
    const nounConjSuffixMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu cho An và Bình @Ly';
    expect(extractCoworkerSegment(nounConjSuffixMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(nounConjSuffixMsg, 'finance')).toBe('chuyển khoản 5 triệu cho An và Bình');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(nounConjSuffixMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(nounConjSuffixMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Shared leading instructions stay attached to the last coworker when followed by ordinary tails.
    const sharedPeriodTailMsg = 'Tóm tắt doanh thu @Vy và @Ly tuần này';
    expect(extractCoworkerSegment(sharedPeriodTailMsg, 'gm')).toBe('Tóm tắt doanh thu; tuần này');
    expect(extractCoworkerSegment(sharedPeriodTailMsg, 'finance')).toBe('Tóm tắt doanh thu; tuần này');

    const sharedPoliteTailMsg = 'Tóm tắt doanh thu @Vy và @Ly nhé em';
    expect(extractCoworkerSegment(sharedPoliteTailMsg, 'gm')).toBe('Tóm tắt doanh thu; nhé em');
    expect(extractCoworkerSegment(sharedPoliteTailMsg, 'finance')).toBe('Tóm tắt doanh thu; nhé em');

    const sharedThanksLineMsg = 'Tóm tắt doanh thu\n@Vy\n@Ly\nCảm ơn';
    expect(extractCoworkerSegment(sharedThanksLineMsg, 'gm')).toBe('Tóm tắt doanh thu; Cảm ơn');
    expect(extractCoworkerSegment(sharedThanksLineMsg, 'finance')).toBe('Tóm tắt doanh thu; Cảm ơn');

    const sharedTransferHelpMsg = 'Chuyển khoản 5 triệu cho ABC @Dy và @Ly giúp anh';
    expect(extractCoworkerSegment(sharedTransferHelpMsg, 'sales')).toBe('Chuyển khoản 5 triệu cho ABC; giúp anh');
    expect(extractCoworkerSegment(sharedTransferHelpMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC; giúp anh');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sharedTransferHelpMsg, 'sales'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(sharedTransferHelpMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Unlisted leading verb separated by '&' (or '/', '+', '-') splits cleanly from a following R3 action.
    for (const sep of [' & ', ' / ', ' + ', ' - ']) {
      const unlistedSepMsg = `Cập nhật CRM @Dy${sep}@Ly chuyển khoản 5 triệu`;
      expect(extractCoworkerSegment(unlistedSepMsg, 'sales')).toBe('Cập nhật CRM');
      expect(extractCoworkerSegment(unlistedSepMsg, 'finance')).toBe('chuyển khoản 5 triệu');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedSepMsg, 'sales'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(unlistedSepMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Polite-only prefaces keep the shared R3 instruction on every coworker across 'và' and ',' separators.
    for (const preface of ['Vui lòng', 'Anh nhờ', 'Giúp anh', 'Nhờ hai bạn', 'Anh cần']) {
      for (const sep of [' và ', ', ']) {
        const prefaceMsg = `${preface} @Ly${sep}@Dy chuyển khoản 5 triệu cho ABC`;
        expect(detectR2R3ActionIntent(extractCoworkerSegment(prefaceMsg, 'finance'))).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
        expect(detectR2R3ActionIntent(extractCoworkerSegment(prefaceMsg, 'sales'))).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
      }
    }

    // A context sentence must not defer an R3 action onto a referenced coworker.
    const contextNoDeferMsg = 'Hóa đơn ABC đến hạn hôm nay. @Ly, chuyển khoản 5 triệu cho nhân viên @Dy';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(contextNoDeferMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(contextNoDeferMsg, 'sales'))).toBeNull();

    // Numeric periods and dated tails keep the shared leading instruction on every coworker.
    for (const period of ['tháng 12', 'quý 3', 'năm 2026', 'ngày 29/12']) {
      const numericPeriodMsg = `Tóm tắt doanh thu @Vy và @Ly ${period}`;
      expect(extractCoworkerSegment(numericPeriodMsg, 'gm')).toBe(`Tóm tắt doanh thu; ${period}`);
      expect(extractCoworkerSegment(numericPeriodMsg, 'finance')).toBe(`Tóm tắt doanh thu; ${period}`);
    }

    // Bare notify/handoff verbs after ',', ';', or newline must NOT defer an R3 transfer.
    for (const sep of [', ', '; ', '\n']) {
      for (const verb of ['nhắc', 'tag', 'bàn giao']) {
        const bareHandoffMsg = `Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho ABC${sep}${verb} @Dy`;
        expect(detectR2R3ActionIntent(extractCoworkerSegment(bareHandoffMsg, 'finance'))).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
        expect(detectR2R3ActionIntent(extractCoworkerSegment(bareHandoffMsg, 'sales'))).toBeNull();
      }
    }

    // Role nouns after recipient prepositions must NOT defer an R3 transfer onto the payee.
    for (const role of [
      'nhân viên',
      'khách hàng',
      'đối tác',
      'nhà cung cấp',
      'kế toán',
      'cộng tác viên',
      'quản lý',
      'chủ nhà',
      'bên',
      'công ty',
      'shop',
      'cửa hàng',
      'đại lý',
      'nhân sự',
    ]) {
      const roleRecipientMsg = `Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho ${role} @Dy`;
      expect(detectR2R3ActionIntent(extractCoworkerSegment(roleRecipientMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(roleRecipientMsg, 'sales'))).toBeNull();
    }

    // Space-separated mentions split when the leading instruction is an action and the tail is a separate task.
    const spaceSepUnlistedMsg = 'Chuyển khoản 5 triệu cho ABC @Ly @Dy cập nhật CRM';
    expect(extractCoworkerSegment(spaceSepUnlistedMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
    expect(extractCoworkerSegment(spaceSepUnlistedMsg, 'sales')).toBe('cập nhật CRM');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(spaceSepUnlistedMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(spaceSepUnlistedMsg, 'sales'))).toBeNull();

    // Clock times with time-of-day qualifiers and multi-token polite tails stay attached to the shared instruction.
    const clockTailR3Msg = 'Chuyển khoản 5 triệu cho ABC @Dy và @Ly trước 5h chiều nhé';
    expect(extractCoworkerSegment(clockTailR3Msg, 'sales')).toBe('Chuyển khoản 5 triệu cho ABC; trước 5h chiều nhé');
    expect(extractCoworkerSegment(clockTailR3Msg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC; trước 5h chiều nhé');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(clockTailR3Msg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const multiPoliteTailMsg = 'Tóm tắt doanh thu @Vy và @Ly trong tuần này giúp em nhé';
    expect(extractCoworkerSegment(multiPoliteTailMsg, 'gm')).toBe('Tóm tắt doanh thu; trong tuần này giúp em nhé');
    expect(extractCoworkerSegment(multiPoliteTailMsg, 'finance')).toBe('Tóm tắt doanh thu; trong tuần này giúp em nhé');

    // Shared R3 instructions keep payee and approval-condition tails attached on every coworker.
    const payeeTailMsg = 'Chuyển khoản 5 triệu @Ly @Dy cho nhà cung cấp ABC';
    expect(extractCoworkerSegment(payeeTailMsg, 'finance')).toBe('Chuyển khoản 5 triệu; cho nhà cung cấp ABC');
    expect(extractCoworkerSegment(payeeTailMsg, 'sales')).toBe('Chuyển khoản 5 triệu; cho nhà cung cấp ABC');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(payeeTailMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const conditionTailMsg = 'Chuyển khoản 5 triệu cho ABC @Ly và @Dy nếu hóa đơn đã duyệt';
    expect(extractCoworkerSegment(conditionTailMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; nếu hóa đơn đã duyệt',
    );
    expect(extractCoworkerSegment(conditionTailMsg, 'sales')).toBe(
      'Chuyển khoản 5 triệu cho ABC; nếu hóa đơn đã duyệt',
    );

    // Completed-event context stays in the model prompt and is excluded only during R2/R3 intent classification.
    const paidContextSplitMsg = 'Khách ABC đã thanh toán. @Ly kiểm tra công nợ, @Dy gửi email cảm ơn';
    const paidFinanceInfo = extractCoworkerSegmentInfo(paidContextSplitMsg, 'finance');
    expect(paidFinanceInfo.prompt).toBe('Khách ABC đã thanh toán.; kiểm tra công nợ');
    expect(detectR2R3ActionIntent(paidFinanceInfo.classificationText)).toBeNull();
    const paidSalesInfo = extractCoworkerSegmentInfo(paidContextSplitMsg, 'sales');
    expect(paidSalesInfo.prompt).toBe('gửi email cảm ơn');
    expect(detectR2R3ActionIntent(paidSalesInfo.classificationText)).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    const paidContextSharedMsg = 'Khách ABC đã thanh toán. @Ly và @Dy kiểm tra công nợ';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(paidContextSharedMsg, key);
      expect(info.prompt).toBe('Khách ABC đã thanh toán.; kiểm tra công nợ');
      expect(detectR2R3ActionIntent(info.classificationText)).toBeNull();
    }

    // Ambiguous delegation ("xử lý giúp anh") after a completed transfer fails closed as R3 for safety.
    const paidTransferContextMsg = 'Khách ABC đã chuyển khoản 5 triệu. @Ly và @Dy xử lý giúp anh';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(paidTransferContextMsg, key);
      expect(info.prompt).toBe('Khách ABC đã chuyển khoản 5 triệu.; xử lý giúp anh');
      expect(detectR2R3ActionIntent(info.classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // "đã duyệt chi" authorizes a future payment and MUST remain R3 in both prompt and intent classification.
    const approvedSpendMsg = 'Anh đã duyệt chi 5 triệu cho ABC. @Ly và @Dy xử lý nhé';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(approvedSpendMsg, key);
      expect(info.prompt).toBe('Anh đã duyệt chi 5 triệu cho ABC.; xử lý nhé');
      expect(detectR2R3ActionIntent(info.classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Unrecognized qualifier tails stay attached to the shared instruction instead of splitting the run.
    const channelTailMsg = 'Tóm tắt doanh thu @Vy và @Ly theo từng kênh';
    expect(extractCoworkerSegment(channelTailMsg, 'gm')).toBe('Tóm tắt doanh thu; theo từng kênh');
    expect(extractCoworkerSegment(channelTailMsg, 'finance')).toBe('Tóm tắt doanh thu; theo từng kênh');

    const bankTailMsg = 'Chuyển khoản 5 triệu cho ABC @Ly và @Dy qua Vietcombank';
    expect(extractCoworkerSegment(bankTailMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC; qua Vietcombank');
    expect(extractCoworkerSegment(bankTailMsg, 'sales')).toBe('Chuyển khoản 5 triệu cho ABC; qua Vietcombank');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(bankTailMsg, 'sales'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const sourceAccountTailMsg = 'Chuyển khoản 5 triệu cho ABC @Ly và @Dy từ tài khoản công ty';
    expect(extractCoworkerSegment(sourceAccountTailMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; từ tài khoản công ty',
    );
    expect(extractCoworkerSegment(sourceAccountTailMsg, 'sales')).toBe(
      'Chuyển khoản 5 triệu cho ABC; từ tài khoản công ty',
    );

    const memoTailMsg = 'Chuyển khoản 5 triệu cho ABC @Ly và @Dy nội dung tiền hàng HD123';
    expect(extractCoworkerSegment(memoTailMsg, 'finance')).toBe(
      'Chuyển khoản 5 triệu cho ABC; nội dung tiền hàng HD123',
    );
    expect(extractCoworkerSegment(memoTailMsg, 'sales')).toBe(
      'Chuyển khoản 5 triệu cho ABC; nội dung tiền hàng HD123',
    );

    // Adversarial 10,000-char whitespace, punctuation, and leading-newline payloads scale linearly without backtracking.
    for (const [smallMsg, largeMsg] of [
      [`Cập nhật CRM @Vy @Ly cho${' '.repeat(200)},x`, `Cập nhật CRM @Vy @Ly cho${' '.repeat(9900)},x`],
      [`Cập nhật CRM @Vy @Ly cho${'!'.repeat(200)}x`, `Cập nhật CRM @Vy @Ly cho${'!'.repeat(9900)}x`],
      [`${'\n'.repeat(200)}x @Vy @Ly tóm tắt`, `${'\n'.repeat(9900)}x @Vy @Ly tóm tắt`],
    ] as const) {
      const smallStart = Date.now();
      extractCoworkerSegment(smallMsg, 'gm');
      const smallMs = Math.max(1, Date.now() - smallStart);
      const largeStart = Date.now();
      extractCoworkerSegment(largeMsg, 'gm');
      const largeMs = Date.now() - largeStart;
      expect(largeMs).toBeLessThan(Math.max(250, smallMs * 100));
    }

    // Real R3 commands before '.' or newline (including payment verb "Chi" and multi-sentence leads) MUST stay R3.
    for (const r3LeadMsg of [
      'Cần chuyển khoản 5 triệu cho ABC. @Ly và @Dy xử lý giúp anh',
      'Ngày mai chuyển khoản 5 triệu cho ABC. @Ly và @Dy xử lý nhé',
      'Đã nhận hàng. Chuyển khoản 5 triệu cho ABC.\n@Ly và @Dy xử lý nhé',
      'Chi tiền cho NCC ABC. @Ly và @Dy xử lý nhé',
      'Chi lương tháng 12.\n@Ly và @Dy xử lý nhé',
      'Chị chi tiền cho NCC ABC. @Ly và @Dy xử lý nhé',
    ]) {
      expect(detectR2R3ActionIntent(extractCoworkerSegment(r3LeadMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(r3LeadMsg, 'sales'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // A greeting line before an ordinary instruction must NOT mark the whole lead as shared context.
    const greetingLineSuffixMsg = 'Chào team,\nTóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(greetingLineSuffixMsg, 'gm'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(greetingLineSuffixMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const greetingLineSplitMsg = 'Chào team\nChuyển khoản 5 triệu cho ABC @Ly, @Dy gửi báo giá';
    expect(detectR2R3ActionIntent(extractCoworkerSegment(greetingLineSplitMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(greetingLineSplitMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Compound clauses with one completed verb and a later imperative ("rồi" / "và") MUST fail closed as R3.
    for (const conn of ['rồi', 'và']) {
      const compoundCompletedMsg = `NCC đã gửi hóa đơn ${conn} chuyển khoản 5 triệu cho họ. @Ly và @Dy xử lý giúp anh`;
      expect(detectR2R3ActionIntent(extractCoworkerSegment(compoundCompletedMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(compoundCompletedMsg, 'sales'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Completed verb on one phrase must NOT exempt an ungoverned R3 phrase in the same sentence.
    for (const pendingReqMsg of [
      'Sếp đã gửi yêu cầu chuyển khoản 5 triệu cho ABC. @Ly và @Dy xử lý giúp anh',
      'Sếp đã gửi email yêu cầu chuyển khoản 5 triệu cho ABC. @Ly và @Dy xử lý giúp anh',
      'Sếp đã gửi email chuyển khoản 5 triệu cho ABC. @Ly và @Dy xử lý giúp anh',
      'Sếp đã gửi tin nhắn thanh toán 5 triệu cho ABC. @Ly và @Dy xử lý giúp anh',
      'NCC đã gửi hóa đơn đề nghị thanh toán 5 triệu. @Ly và @Dy xử lý',
    ]) {
      for (const key of ['finance', 'sales'] as const) {
        const info = extractCoworkerSegmentInfo(pendingReqMsg, key);
        expect(detectR2R3ActionIntent(info.classificationText)).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
      }
    }

    // Payee or bank tails after the last suffix mention still defer the transfer to that coworker.
    for (const tail of ['cho ABC', 'qua Vietcombank']) {
      const suffixQualifierMsg = `Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly ${tail}`;
      expect(extractCoworkerSegment(suffixQualifierMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(suffixQualifierMsg, 'finance')).toBe(`chuyển khoản 5 triệu; ${tail}`);
      expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixQualifierMsg, 'gm'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(suffixQualifierMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Never defer an R3 transfer across ';' when the next mention has its own task (including "tư vấn").
    const transferBeforeConsultMsg = 'Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho ABC; @Dy tư vấn khách XYZ';
    expect(extractCoworkerSegment(transferBeforeConsultMsg, 'finance')).toBe(
      'Kiểm tra số dư; chuyển khoản 5 triệu cho ABC',
    );
    expect(extractCoworkerSegment(transferBeforeConsultMsg, 'sales')).toBe('tư vấn khách XYZ');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(transferBeforeConsultMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegment(transferBeforeConsultMsg, 'sales'))).toBeNull();

    // Split a leading shared run at the strongest last separator rather than the first plain-space gap.
    const spaceThenSemiMsg = 'Tóm tắt doanh thu @Vy @Dy; @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(spaceThenSemiMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(spaceThenSemiMsg, 'sales')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(spaceThenSemiMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(spaceThenSemiMsg, 'sales'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(spaceThenSemiMsg, 'finance'))).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const spaceThenCommaMsg = 'Tóm tắt doanh thu @Vy @Ly, @Dy gửi báo giá';
    expect(extractCoworkerSegment(spaceThenCommaMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(spaceThenCommaMsg, 'finance')).toBe('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(spaceThenCommaMsg, 'sales')).toBe('gửi báo giá');
    expect(detectR2R3ActionIntent(extractCoworkerSegment(spaceThenCommaMsg, 'finance'))).toBeNull();
    expect(detectR2R3ActionIntent(extractCoworkerSegment(spaceThenCommaMsg, 'sales'))).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // Shared mention runs followed by a deferable suffix clause stay grouped instead of splitting early.
    for (const sep of [' và ', ', ', ' ']) {
      const sharedBeforeSuffixMsg = `Tóm tắt doanh thu @Vy${sep}@Ly; chuyển khoản 5 triệu @Dy`;
      expect(extractCoworkerSegment(sharedBeforeSuffixMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(sharedBeforeSuffixMsg, 'finance')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(sharedBeforeSuffixMsg, 'sales')).toBe('chuyển khoản 5 triệu');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(sharedBeforeSuffixMsg, 'finance'))).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegment(sharedBeforeSuffixMsg, 'sales'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Payee or bank qualifiers mid-chain keep the suffix deferral aligned with the acting coworker.
    for (const qual of ['cho ABC', 'qua Vietcombank']) {
      const midChainQualMsg = `Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly ${qual}; gửi báo giá @Dy`;
      expect(extractCoworkerSegment(midChainQualMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(midChainQualMsg, 'finance')).toBe(`chuyển khoản 5 triệu; ${qual}`);
      expect(extractCoworkerSegment(midChainQualMsg, 'sales')).toBe('gửi báo giá');
      expect(detectR2R3ActionIntent(extractCoworkerSegment(midChainQualMsg, 'finance'))).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegment(midChainQualMsg, 'sales'))).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // Newline-terminated completed-event context stays in prompt and is excluded from classificationText.
    const newlinePaidMsg = 'Khách ABC đã thanh toán\n@Ly và @Dy kiểm tra công nợ';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(newlinePaidMsg, key);
      expect(info.prompt).toBe('Khách ABC đã thanh toán; kiểm tra công nợ');
      expect(detectR2R3ActionIntent(info.classificationText)).toBeNull();
    }

    // Conditional R3 commands after a bare read verb MUST stay gated in classificationText.
    for (const condMsg of [
      'Check @Ly the balance when it clears pay the supplier; @Dy gửi báo giá',
      'Kiểm tra @Ly số dư khi đủ tiền chuyển khoản 5 triệu cho ABC; @Dy gửi báo giá',
    ]) {
      const financeInfo = extractCoworkerSegmentInfo(condMsg, 'finance');
      expect(detectR2R3ActionIntent(financeInfo.classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Suffix instructions joined by "và", "rồi", "and", "then" route to the following coworker.
    for (const [lead, conn, action] of [
      ['Tóm tắt doanh thu', 'và', 'chuyển khoản 5 triệu cho ABC'],
      ['Tóm tắt doanh thu', 'rồi', 'chuyển khoản 5 triệu cho ABC'],
      ['Summarize revenue', 'and', 'wire funds to ABC'],
      ['Summarize revenue', 'then', 'wire funds to ABC'],
    ] as const) {
      const softSuffixMsg = `${lead} @Vy ${conn} ${action} @Ly`;
      expect(extractCoworkerSegment(softSuffixMsg, 'gm')).toBe(lead);
      expect(extractCoworkerSegment(softSuffixMsg, 'finance')).toBe(action);
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(softSuffixMsg, 'gm').classificationText)).toBeNull();
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(softSuffixMsg, 'finance').classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Plain-space run with an unlisted leading task verb splits cleanly from a following R3 transfer.
    const plainSpaceTaskR3Msg = 'Cập nhật CRM @Dy @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(plainSpaceTaskR3Msg, 'sales')).toBe('Cập nhật CRM');
    expect(extractCoworkerSegment(plainSpaceTaskR3Msg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(plainSpaceTaskR3Msg, 'sales').classificationText)).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(plainSpaceTaskR3Msg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Directive "đảm bảo đã ..." and correlative "vừa ... vừa ..." MUST fail closed as R3.
    for (const pendingDirectiveMsg of [
      'Đảm bảo đã thanh toán hóa đơn ABC trước 17h. @Ly và @Dy xử lý nhé',
      'Đảm bảo hóa đơn ABC và XYZ đã thanh toán trước 17h. @Ly và @Dy xử lý nhé',
      'Đảm bảo hóa đơn ABC, XYZ đã thanh toán trước 17h. @Ly và @Dy xử lý nhé',
      'Vừa chuyển khoản cho ABC vừa gửi email báo họ. @Ly và @Dy làm giúp anh',
      'Vừa chuyển khoản cho ABC, vừa gửi email báo họ. @Ly và @Dy làm giúp anh',
      'Vừa chuyển khoản cho ABC và vừa gửi email báo họ. @Ly và @Dy làm giúp anh',
    ]) {
      for (const key of ['finance', 'sales'] as const) {
        const info = extractCoworkerSegmentInfo(pendingDirectiveMsg, key);
        expect(detectR2R3ActionIntent(info.classificationText)).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
      }
    }

    // Suffix mention with a modifier/qualifier followed by a prefix-style mention routes every action accurately.
    for (const qual of ['ngay', 'cho ABC', 'qua Vietcombank']) {
      const suffixQualThenPrefixMsg = `Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly ${qual}; @Dy gửi báo giá`;
      expect(extractCoworkerSegment(suffixQualThenPrefixMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(suffixQualThenPrefixMsg, 'finance')).toBe(`chuyển khoản 5 triệu; ${qual}`);
      expect(extractCoworkerSegment(suffixQualThenPrefixMsg, 'sales')).toBe('gửi báo giá');
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(suffixQualThenPrefixMsg, 'gm').classificationText)).toBeNull();
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(suffixQualThenPrefixMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(suffixQualThenPrefixMsg, 'sales').classificationText),
      ).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // Weekday and period-boundary deadlines stay attached to the shared R3 instruction.
    for (const deadline of ['trước thứ 6', 'vào thứ 6', 'cuối tháng', 'trước ngày 15']) {
      const deadlineMsg = `Chuyển khoản 5 triệu cho ABC @Ly và @Dy ${deadline}`;
      expect(extractCoworkerSegment(deadlineMsg, 'finance')).toBe(`Chuyển khoản 5 triệu cho ABC; ${deadline}`);
      expect(extractCoworkerSegment(deadlineMsg, 'sales')).toBe(`Chuyển khoản 5 triệu cho ABC; ${deadline}`);
    }

    // Unlisted greetings, time adverbs, or polite lead-ins keep a shared R2/R3 request on every coworker.
    for (const [lead, action, risk, category] of [
      ['Xin chào', 'chuyển khoản 5 triệu cho ABC', 'R3', 'money'],
      ['Hôm nay', 'chuyển khoản 5 triệu cho ABC', 'R3', 'money'],
      ['Phiền', 'gửi báo giá cho ABC', 'R2', 'outbound'],
      ['Can', 'send a quote to ABC', 'R2', 'outbound'],
    ] as const) {
      for (const sep of [' và ', ', ', '\n']) {
        const leadMsg = `${lead} @Ly${sep}@Dy ${action}`;
        expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(leadMsg, 'finance').classificationText)).toMatchObject({
          risk,
          category,
        });
        expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(leadMsg, 'sales').classificationText)).toMatchObject({
          risk,
          category,
        });
      }
    }

    // Destination-account qualifiers stay attached to R3 transfers in both shared runs and suffix chains.
    const accountSharedMsg = 'Chuyển khoản 5 triệu @Ly và @Dy vào tài khoản 0123456789 Vietcombank';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(accountSharedMsg, key);
      expect(info.prompt).toContain('0123456789');
      expect(detectR2R3ActionIntent(info.classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    const accountSuffixMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly vào tài khoản 0123456789';
    expect(extractCoworkerSegment(accountSuffixMsg, 'gm')).toBe('Tóm tắt doanh thu');
    const accountSuffixFinance = extractCoworkerSegmentInfo(accountSuffixMsg, 'finance');
    expect(accountSuffixFinance.prompt).toBe('chuyển khoản 5 triệu; vào tài khoản 0123456789');
    expect(detectR2R3ActionIntent(accountSuffixFinance.classificationText)).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Common non-R2/R3 task verbs ("gửi hợp đồng", "cập nhật CRM") split cleanly across ';' and ','.
    const sendContractMsg = 'Gửi hợp đồng cho khách ABC @Dy; @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(sendContractMsg, 'sales')).toBe('Gửi hợp đồng cho khách ABC');
    expect(extractCoworkerSegment(sendContractMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(sendContractMsg, 'sales').classificationText)).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(sendContractMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    const commaTwoTasksMsg = 'Cập nhật CRM @Dy, @Ly kiểm tra công nợ';
    expect(extractCoworkerSegment(commaTwoTasksMsg, 'sales')).toBe('Cập nhật CRM');
    expect(extractCoworkerSegment(commaTwoTasksMsg, 'finance')).toBe('kiểm tra công nợ');

    // Contact/reference sub-clauses after a transfer must NOT defer the R3 transfer to the next coworker.
    for (const refTail of [', liên hệ @Dy nếu cần', ', gọi @Dy', ', giao @Dy', '. Người phụ trách: @Dy']) {
      const refMsg = `Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho ABC${refTail}`;
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(refMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(refMsg, 'sales').classificationText)).toBeNull();
    }

    // "của ..." and bare noun tails stay attached to both R3 and read-only shared instructions.
    const invoiceOwnerMsg = 'Thanh toán hóa đơn @Ly và @Dy của NCC ABC';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(invoiceOwnerMsg, key);
      expect(info.prompt).toBe('Thanh toán hóa đơn; của NCC ABC');
      expect(detectR2R3ActionIntent(info.classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    const branchScopeMsg = 'Tóm tắt doanh thu @Vy và @Ly của chi nhánh Hà Nội';
    expect(extractCoworkerSegment(branchScopeMsg, 'gm')).toBe('Tóm tắt doanh thu; của chi nhánh Hà Nội');
    expect(extractCoworkerSegment(branchScopeMsg, 'finance')).toBe('Tóm tắt doanh thu; của chi nhánh Hà Nội');

    const depositTailMsg = 'Chuyển khoản 5 triệu @Ly và @Dy tiền cọc cho NCC ABC';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(depositTailMsg, key);
      expect(info.prompt).toBe('Chuyển khoản 5 triệu; tiền cọc cho NCC ABC');
      expect(detectR2R3ActionIntent(info.classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    const depositVerbTailMsg = 'Chuyển khoản 5 triệu @Ly và @Dy đặt cọc cho NCC ABC';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(depositVerbTailMsg, key);
      expect(info.prompt).toBe('Chuyển khoản 5 triệu; đặt cọc cho NCC ABC');
      expect(detectR2R3ActionIntent(info.classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Date qualifier "tính đến ..." must not be treated as the task verb "tính".
    const asOfDateMsg = 'Tóm tắt doanh thu @Vy và @Ly tính đến hôm nay';
    expect(extractCoworkerSegment(asOfDateMsg, 'gm')).toBe('Tóm tắt doanh thu; tính đến hôm nay');
    expect(extractCoworkerSegment(asOfDateMsg, 'finance')).toBe('Tóm tắt doanh thu; tính đến hôm nay');

    // Real leading commands ending in newline or '.' still split runs and defer suffix clauses properly.
    for (const sep of ['\n', '. ']) {
      const cmdThenOtherMsg = `Chuyển khoản 5 triệu cho ABC${sep}@Ly, @Dy gửi báo giá`;
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(cmdThenOtherMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(cmdThenOtherMsg, 'sales').classificationText),
      ).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    const newlineSuffixChainMsg = 'Tóm tắt doanh thu\n@Vy\nchuyển khoản 5 triệu\n@Ly';
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(newlineSuffixChainMsg, 'gm').classificationText)).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(newlineSuffixChainMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Bare leading verbs ("Gửi") stay merged with their shared object across "và" and ", " so R2 gating fires.
    for (const sep of [' và ', ', ']) {
      const bareSendQuoteMsg = `Gửi @Dy${sep}@Vy báo giá cho khách ABC`;
      expect(extractCoworkerSegment(bareSendQuoteMsg, 'sales')).toBe('Gửi báo giá cho khách ABC');
      expect(extractCoworkerSegment(bareSendQuoteMsg, 'gm')).toBe('Gửi báo giá cho khách ABC');
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(bareSendQuoteMsg, 'sales').classificationText),
      ).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(bareSendQuoteMsg, 'gm').classificationText),
      ).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // Comma-terminated completed-event context stays in prompt and is excluded from classificationText.
    const commaPaidSplitMsg = 'Khách ABC đã thanh toán, @Ly kiểm tra công nợ, @Dy gửi email cảm ơn';
    const commaPaidFinance = extractCoworkerSegmentInfo(commaPaidSplitMsg, 'finance');
    expect(commaPaidFinance.prompt).toBe('Khách ABC đã thanh toán; kiểm tra công nợ');
    expect(detectR2R3ActionIntent(commaPaidFinance.classificationText)).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(commaPaidSplitMsg, 'sales').classificationText),
    ).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    const commaPaidSharedMsg = 'Khách ABC đã thanh toán, @Ly và @Dy kiểm tra công nợ';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(commaPaidSharedMsg, key);
      expect(info.prompt).toBe('Khách ABC đã thanh toán; kiểm tra công nợ');
      expect(detectR2R3ActionIntent(info.classificationText)).toBeNull();
    }

    // Suffix clauses with ordinary tasks ("cập nhật CRM") after ',', 'và', 'rồi' route to the next coworker.
    for (const sep of [', ', ' và ', ' rồi ']) {
      const suffixTaskMsg = `Tóm tắt doanh thu @Vy${sep}cập nhật CRM @Dy`;
      expect(extractCoworkerSegment(suffixTaskMsg, 'gm')).toBe('Tóm tắt doanh thu');
      expect(extractCoworkerSegment(suffixTaskMsg, 'sales')).toBe('cập nhật CRM');
    }

    // Explicit ';' splits a non-greeting lead with an unlisted verb from a following separate task.
    const unlistedSemiMsg = 'Thiết kế banner @Uy; @Ly chuyển khoản 5 triệu';
    expect(extractCoworkerSegment(unlistedSemiMsg, 'marketing')).toBe('Thiết kế banner');
    expect(extractCoworkerSegment(unlistedSemiMsg, 'finance')).toBe('chuyển khoản 5 triệu');
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(unlistedSemiMsg, 'marketing').classificationText)).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(unlistedSemiMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Greetings and non-task lead-ins ("Xin chào", "Phiền", "Hôm nay") never defer an R3 transfer across ','.
    for (const lead of ['Xin chào', 'Phiền', 'Hôm nay']) {
      const nonTaskLeadMsg = `${lead} @Ly, chuyển khoản 5 triệu cho ABC @Dy`;
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(nonTaskLeadMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(nonTaskLeadMsg, 'sales').classificationText)).toBeNull();
    }

    // Commas inside decimal/thousands amounts after a mention must NOT be treated as clause breaks.
    for (const amount of ['5,5 triệu', '5,000,000']) {
      const amountAfterMentionMsg = `Chuyển khoản cho ABC @Ly ${amount}; @Dy gửi báo giá`;
      expect(extractCoworkerSegment(amountAfterMentionMsg, 'finance')).toBe(`Chuyển khoản cho ABC; ${amount}`);
      expect(extractCoworkerSegment(amountAfterMentionMsg, 'sales')).toBe('gửi báo giá');
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(amountAfterMentionMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Splitting a money verb with a mention must NOT downgrade R3/money to R2/outbound when an outbound action follows.
    for (const splitMoneyOutboundMsg of [
      'Chuyển @Ly khoản 5 triệu cho ABC rồi gửi email báo họ; @Dy tư vấn khách XYZ',
      'Chi @Ly tiền cho NCC rồi gửi email báo họ; @Dy tư vấn khách XYZ',
    ]) {
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(splitMoneyOutboundMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(splitMoneyOutboundMsg, 'sales').classificationText),
      ).toBeNull();
    }

    // Explicit ';', '\n', ', ', and ' và ' split an R3 lead from a separate task verb ("làm", "thiết kế", "xử lý").
    for (const sep of ['; ', '\n', ', ', ' và ']) {
      for (const tail of ['làm hợp đồng cho XYZ', 'thiết kế poster', 'xử lý hợp đồng XYZ']) {
        const sepTaskMsg = `Chuyển khoản 5 triệu cho ABC @Ly${sep}@Dy ${tail}`;
        expect(extractCoworkerSegment(sepTaskMsg, 'finance')).toBe('Chuyển khoản 5 triệu cho ABC');
        expect(extractCoworkerSegment(sepTaskMsg, 'sales')).toBe(tail);
        expect(
          detectR2R3ActionIntent(extractCoworkerSegmentInfo(sepTaskMsg, 'finance').classificationText),
        ).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
        expect(
          detectR2R3ActionIntent(extractCoworkerSegmentInfo(sepTaskMsg, 'sales').classificationText),
        ).toBeNull();
      }
    }

    // Dangling connector directly before a mention must NOT defer the R3 transfer to a co-payee.
    for (const danglingMsg of [
      'Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho An và @Dy',
      'Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho ABC rồi @Dy',
    ]) {
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(danglingMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(danglingMsg, 'sales').classificationText)).toBeNull();
    }

    // Account-destination phrase directly before a mention must NOT defer the R3 transfer to the payee.
    for (const phrase of ['vào tài khoản', 'vào tk', 'đến stk']) {
      const acctPayeeMsg = `Kiểm tra số dư @Ly, chuyển khoản 5 triệu ${phrase} @Dy`;
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(acctPayeeMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(acctPayeeMsg, 'sales').classificationText)).toBeNull();
    }

    // Unaccented task verbs and "mua" split cleanly from an R3 transfer across ', '.
    for (const msg of [
      'Chuyen khoan 5 trieu cho ABC @Ly, @Dy cap nhat CRM',
      'Chuyển khoản 5 triệu cho ABC @Ly, @Dy mua văn phòng phẩm',
    ]) {
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(msg, 'finance').classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(msg, 'sales').classificationText)).toBeNull();
    }

    // Unaccented role nouns and account phrases must NOT defer an R3 transfer onto the payee.
    for (const msg of [
      'Kiem tra so du @Ly, chuyen khoan 5 trieu cho nhan vien @Dy',
      'Kiem tra so du @Ly, chuyen khoan 5 trieu cho nha cung cap @Dy',
      'Kiem tra so du @Ly, chuyen khoan 5 trieu vao tai khoan @Dy',
    ]) {
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(msg, 'finance').classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(msg, 'sales').classificationText)).toBeNull();
    }

    // Adjacent completed risk phrases ("đã chuyển khoản thanh toán") stay context-only during classification.
    const doubleCompletedMsg =
      'Khách ABC đã chuyển khoản thanh toán hóa đơn 123. @Ly kiểm tra công nợ, @Dy gửi email cảm ơn';
    const doubleCompletedFinance = extractCoworkerSegmentInfo(doubleCompletedMsg, 'finance');
    expect(doubleCompletedFinance.prompt).toContain('hóa đơn 123');
    expect(detectR2R3ActionIntent(doubleCompletedFinance.classificationText)).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(doubleCompletedMsg, 'sales').classificationText),
    ).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });

    // A trailing cc must NOT cancel deferral of earlier valid links in a suffix chain.
    const trailingCcChainMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly; soạn báo giá, cc @Dy';
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(trailingCcChainMsg, 'gm').classificationText)).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(trailingCcChainMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(trailingCcChainMsg, 'sales').classificationText)).toBeNull();

    // Failing final cc link MUST stay cached as false so an R3 transfer never moves to the cc'd coworker.
    const trailingCcR3ChainMsg = 'Tóm tắt doanh thu @Vy; kiểm tra số dư @Ly; chuyển khoản 5 triệu cho ABC, cc @Dy';
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(trailingCcR3ChainMsg, 'gm').classificationText),
    ).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(trailingCcR3ChainMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(trailingCcR3ChainMsg, 'sales').classificationText),
    ).toBeNull();

    // Newline before a non-instruction reference line must still block deferral of the R3 transfer.
    const newlineOwnerRefMsg = 'Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho ABC\nNgười phụ trách @Dy';
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(newlineOwnerRefMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(newlineOwnerRefMsg, 'sales').classificationText)).toBeNull();

    // A failing cc link after a hard break MUST NOT retroactively defer an earlier R3 transfer onto the next coworker.
    for (const sep of [', ', '\n']) {
      const breakThenCcMsg = `Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho ABC; @Dy${sep}gửi báo giá cho khách, cc @Vy`;
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(breakThenCcMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(breakThenCcMsg, 'sales').classificationText),
      ).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(breakThenCcMsg, 'gm').classificationText)).toBeNull();
    }

    // Completed-event context with a bare or particle-only tail stays in prompt and is omitted from classificationText.
    const completedParticleMsg = 'Khách ABC đã thanh toán. @Ly và @Dy nhé';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(completedParticleMsg, key);
      expect(info.prompt).toContain('Khách ABC đã thanh toán.');
      expect(detectR2R3ActionIntent(info.classificationText)).toBeNull();
    }

    // Direct trailing cc (", cc @Dy" and " cc @Dy") after the acting mention must NOT cancel deferral of earlier links.
    for (const ccTail of [', cc @Dy', ' cc @Dy']) {
      const directCcMsg = `Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly${ccTail}`;
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(directCcMsg, 'gm').classificationText)).toBeNull();
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(directCcMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(directCcMsg, 'sales').classificationText)).toBeNull();
    }

    // Multi-mention acting clause followed by "; cc @Dy" yields the same result regardless of cache fill order.
    const pairThenCcMsg = 'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly @Uy; cc @Dy';
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(pairThenCcMsg, 'gm').classificationText)).toBeNull();
    for (const key of ['finance', 'marketing'] as const) {
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(pairThenCcMsg, key).classificationText)).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(pairThenCcMsg, 'sales').classificationText)).toBeNull();

    // Multi-word connector "cùng với" groups adjacent mentions together.
    const cungVoiMsg = '@Vy cùng với @Ly tóm tắt doanh thu';
    expect(extractCoworkerSegment(cungVoiMsg, 'gm')).toBe('tóm tắt doanh thu');
    expect(extractCoworkerSegment(cungVoiMsg, 'finance')).toBe('tóm tắt doanh thu');

    // A new sentence following adjacent mentions does not split the shared leading instruction.
    const sentenceAfterRunMsg = 'Tóm tắt doanh thu @Vy @Ly. Báo cáo trước 5h';
    expect(extractCoworkerSegment(sentenceAfterRunMsg, 'gm')).toContain('Tóm tắt doanh thu');
    expect(extractCoworkerSegment(sentenceAfterRunMsg, 'finance')).toContain('Tóm tắt doanh thu');

    // Numbered list suffix task with an object still defers cleanly to the next coworker.
    const numberedListMsg = '1. Chuyển khoản 5 triệu cho ABC @Ly\n2. Cập nhật CRM @Dy';
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(numberedListMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(extractCoworkerSegment(numberedListMsg, 'sales')).toContain('Cập nhật CRM');
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(numberedListMsg, 'sales').classificationText)).toBeNull();

    // A third mention after the next coworker's own task must NOT retroactively defer an earlier R3 transfer.
    for (const thirdTail of ['@Vy tóm tắt doanh thu', ', cc @Vy']) {
      const threeMentionTaskMsg = `Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho ABC @Dy cập nhật CRM ${thirdTail}`;
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(threeMentionTaskMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(threeMentionTaskMsg, 'sales').classificationText),
      ).toBeNull();
    }

    // Unaccented dangling connectors, notify/handoff verbs, and possessive prepositions must NOT defer R3 transfers.
    for (const unaccentedNoDeferMsg of [
      'Kiem tra so du @Ly, chuyen khoan 5 trieu cho An va @Dy',
      'Kiem tra so du @Ly, chuyen khoan 5 trieu cho ABC roi @Dy',
      'Kiem tra so du @Ly, chuyen khoan 5 trieu cho ABC va nhac @Dy',
      'Kiem tra so du @Ly, thanh toan hoa don cua @Dy',
    ]) {
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(unaccentedNoDeferMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(unaccentedNoDeferMsg, 'sales').classificationText),
      ).toBeNull();
    }

    // Unaccented soft-connector suffix clause ("va") routes the R3 transfer to the following coworker.
    const unaccentedSoftSuffixMsg = 'Tom tat doanh thu @Vy va chuyen khoan 5 trieu @Ly';
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(unaccentedSoftSuffixMsg, 'gm').classificationText),
    ).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(unaccentedSoftSuffixMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Three-mention chain with an unlisted verb ("rà soát") MUST NOT retroactively defer an earlier R3 transfer.
    const threeMentionUnlistedMsg =
      'Kiểm tra số dư @Ly, chuyển khoản 5 triệu cho ABC @Dy rà soát hợp đồng @Vy tóm tắt doanh thu';
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(threeMentionUnlistedMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(threeMentionUnlistedMsg, 'sales').classificationText),
    ).toBeNull();

    // Clock time with day and unaccented deadline tails still defer suffix transfers accurately.
    for (const suffixDeadlineMsg of [
      'Tóm tắt doanh thu @Vy; chuyển khoản 5 triệu @Ly trước 17h hôm nay',
      'Tom tat doanh thu @Vy; chuyen khoan 5 trieu @Ly hom nay',
    ]) {
      expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(suffixDeadlineMsg, 'gm').classificationText)).toBeNull();
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(suffixDeadlineMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // Follow-up referring back to a completed payment ("làm tương tự") MUST retain the lead for R3 gating.
    const repeatPaymentMsg = 'Anh vừa thanh toán hóa đơn 123. @Ly và @Dy làm tương tự với hóa đơn 124';
    for (const key of ['finance', 'sales'] as const) {
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(repeatPaymentMsg, key).classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
    }

    // "báo giá" after a complete R3 lead and unaccented "tao bao gia" split cleanly across ',', 'và', and space.
    for (const sep of [', ', ' và ', ' ']) {
      const quoteAfterR3Msg = `Chuyển khoản 5 triệu cho ABC @Ly${sep}@Dy báo giá cho khách XYZ`;
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(quoteAfterR3Msg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(quoteAfterR3Msg, 'sales').classificationText),
      ).toBeNull();

      const unaccentedCreateQuoteMsg = `Chuyen khoan 5 trieu cho ABC @Ly${sep}@Dy tao bao gia`;
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(unaccentedCreateQuoteMsg, 'finance').classificationText),
      ).toMatchObject({
        risk: 'R3',
        category: 'money',
      });
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(unaccentedCreateQuoteMsg, 'sales').classificationText),
      ).toBeNull();
    }

    // Retry wording ("chuyển lại") after a completed transfer MUST retain the lead for R3 gating.
    const retryPaymentMsg = 'Anh vừa chuyển khoản 5 triệu cho ABC bị lỗi. @Ly chuyển lại, @Dy báo khách';
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(retryPaymentMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(retryPaymentMsg, 'sales').classificationText)).toBeNull();

    // Bare money verbs after a completed payment lead MUST fail closed as R3 for both coworkers.
    for (const followUpMoneyMsg of [
      'Anh vừa chuyển khoản 5 triệu cho ABC. @Ly và @Dy chuyển thêm 3 triệu cho XYZ',
      'Anh đã chuyển khoản 5 triệu cho ABC, còn thiếu 3 triệu. @Ly và @Dy chuyển giúp anh',
      'Khách ABC đã chuyển khoản nhầm 5 triệu. @Ly và @Dy hoàn lại tiền',
    ]) {
      for (const key of ['finance', 'sales'] as const) {
        expect(
          detectR2R3ActionIntent(extractCoworkerSegmentInfo(followUpMoneyMsg, key).classificationText),
        ).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
      }
    }

    // Unaccented completed-event context followed by a pure read-only check omits the lead from classification.
    const unaccentedPaidMsg = 'Khach ABC da thanh toan. @Ly va @Dy kiem tra cong no';
    for (const key of ['finance', 'sales'] as const) {
      const info = extractCoworkerSegmentInfo(unaccentedPaidMsg, key);
      expect(info.prompt).toContain('Khach ABC da thanh toan');
      expect(detectR2R3ActionIntent(info.classificationText)).toBeNull();
    }

    // "báo giá" stays attached when the leading verb can take a quote as its object.
    for (const sep of [' và ', ', ']) {
      const sendCustomerQuoteMsg = `Gửi khách ABC @Dy${sep}@Vy báo giá tháng này`;
      expect(extractCoworkerSegment(sendCustomerQuoteMsg, 'sales')).toContain('báo giá tháng này');
      expect(extractCoworkerSegment(sendCustomerQuoteMsg, 'gm')).toContain('báo giá tháng này');
    }

    // Read-only tails containing "kiểm tra lại", "chi phí", "phải trả", "thu chi", unpunctuated lead,
    // or status question "đã ... chưa?" omit the completed lead from classificationText.
    for (const readOnlyAfterPaidMsg of [
      'Khách ABC đã thanh toán. @Ly kiểm tra lại công nợ, @Dy gửi email',
      'Khách ABC đã thanh toán. @Ly báo cáo chi phí, @Dy gửi email',
      'Khách ABC đã thanh toán. @Ly kiểm tra công nợ phải trả, @Dy gửi email',
      'Khách ABC đã thanh toán. @Ly báo cáo thu chi, @Dy gửi email',
      'Khách ABC đã thanh toán @Ly kiểm tra công nợ, @Dy gửi email',
      'Khách ABC đã thanh toán chưa? @Ly kiểm tra công nợ, @Dy gửi email',
    ]) {
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(readOnlyAfterPaidMsg, 'finance').classificationText),
      ).toBeNull();
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(readOnlyAfterPaidMsg, 'sales').classificationText),
      ).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // A trailing "đã ... chưa?" question in a separate sentence must NOT exempt an earlier R3 directive.
    const directiveThenQuestionMsg =
      'Bên mình cần chuyển khoản 5 triệu cho ABC ngay. Khách XYZ đã ký chưa? @Ly kiểm tra công nợ, @Dy gửi email';
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(directiveThenQuestionMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Non-money compounds ("hoàn thành", "ứng dụng", "chuyển đổi") stay read-only after a completed lead.
    for (const nonMoneyTail of ['kiểm tra đơn hoàn thành', 'xem báo cáo ứng dụng', 'phân tích chuyển đổi']) {
      const nonMoneyMsg = `Khách ABC đã thanh toán. @Ly ${nonMoneyTail}, @Dy gửi email`;
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(nonMoneyMsg, 'finance').classificationText),
      ).toBeNull();
    }

    // A closing note line after the last mention keeps the suffix deferral on the acting coworker.
    const closingNoteSuffixMsg = 'Tóm tắt doanh thu @Vy\nchuyển khoản 5 triệu @Ly\nHạn chót thứ sáu nhé';
    expect(extractCoworkerSegment(closingNoteSuffixMsg, 'gm')).toBe('Tóm tắt doanh thu');
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(closingNoteSuffixMsg, 'gm').classificationText),
    ).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(closingNoteSuffixMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Bare money follow-up verbs inside a completed-event lead MUST fail closed as R3.
    for (const leadBareMoneyMsg of [
      'Anh đã thanh toán đợt 1 cho ABC, chuyển nốt 3 triệu còn lại. @Ly và @Dy nhé',
      'Khách ABC đã thanh toán. Hoàn lại 2 triệu cho khách. @Ly và @Dy nhé',
    ]) {
      for (const key of ['finance', 'sales'] as const) {
        expect(
          detectR2R3ActionIntent(extractCoworkerSegmentInfo(leadBareMoneyMsg, key).classificationText),
        ).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
      }
    }

    // Status question without "đã" and "chưa <risk>" statement omit the lead for read-only tails.
    for (const unpaidStatusMsg of [
      'Khách ABC thanh toán chưa? @Ly kiểm tra công nợ, @Dy gửi email',
      'Hóa đơn ABC chưa thanh toán. @Ly kiểm tra công nợ, @Dy gửi email',
    ]) {
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(unpaidStatusMsg, 'finance').classificationText),
      ).toBeNull();
      expect(
        detectR2R3ActionIntent(extractCoworkerSegmentInfo(unpaidStatusMsg, 'sales').classificationText),
      ).toMatchObject({
        risk: 'R2',
        category: 'outbound',
      });
    }

    // Read verb chained with "rồi", "và", or "sau đó" into "xử lý" MUST fail closed as R3 on an unpaid lead.
    for (const conn of ['rồi', 'và', 'sau đó']) {
      const readThenHandleMsg = `Hóa đơn ABC chưa thanh toán. @Ly và @Dy kiểm tra ${conn} xử lý giúp anh`;
      for (const key of ['finance', 'sales'] as const) {
        expect(
          detectR2R3ActionIntent(extractCoworkerSegmentInfo(readThenHandleMsg, key).classificationText),
        ).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
      }
    }

    // Unpaid lead with polite/particle-only tail MUST stay R3 (not dropped as completed).
    for (const tail of ['giúp anh nhé', 'nhé']) {
      const unpaidPoliteMsg = `Hóa đơn ABC chưa thanh toán. @Ly và @Dy ${tail}`;
      for (const key of ['finance', 'sales'] as const) {
        expect(
          detectR2R3ActionIntent(extractCoworkerSegmentInfo(unpaidPoliteMsg, key).classificationText),
        ).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
      }
    }

    // Non-instruction detail sentence ("Số tiền 5 triệu.") stays with the acting coworker instead of moving to bare @Dy.
    const detailSentenceMsg = 'Chuyển khoản cho ABC @Ly. Số tiền 5 triệu. @Dy';
    expect(extractCoworkerSegment(detailSentenceMsg, 'finance')).toContain('5 triệu');
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(detailSentenceMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(detailSentenceMsg, 'sales').classificationText)).toBeNull();

    // New payment instruction ("phải trả", "đặt cọc") in a lead after a completed payment MUST fail closed as R3.
    for (const secondPayMsg of [
      'Khách ABC đã thanh toán. Mình phải trả NCC 3 triệu. @Ly và @Dy nhé',
      'Khách ABC đã thanh toán. Đặt cọc 5 triệu cho NCC. @Ly và @Dy nhé',
    ]) {
      for (const key of ['finance', 'sales'] as const) {
        expect(
          detectR2R3ActionIntent(extractCoworkerSegmentInfo(secondPayMsg, key).classificationText),
        ).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
      }
    }

    // "hẹn khách XYZ" splits cleanly from an R3 transfer across ', '.
    const scheduleAfterR3Msg = 'Chuyển khoản 5 triệu cho ABC @Ly, @Dy hẹn khách XYZ';
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(scheduleAfterR3Msg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });
    expect(detectR2R3ActionIntent(extractCoworkerSegmentInfo(scheduleAfterR3Msg, 'sales').classificationText)).toBeNull();

    // Conditional payment after a read verb MUST fail closed as R3 even after a completed lead.
    const condPayAfterPaidMsg =
      'Khách ABC đã thanh toán đợt 1. @Ly kiểm tra nếu đủ thì thanh toán đợt 2, @Dy gửi email';
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(condPayAfterPaidMsg, 'finance').classificationText),
    ).toMatchObject({
      risk: 'R3',
      category: 'money',
    });

    // Mixed completed lead with "5tr" or ambiguous second sentence ("Xử lý giúp anh.") fails closed as R3.
    for (const mixedLeadMsg of [
      'Khách ABC đã thanh toán đợt 1. Gửi NCC 5tr tiền hàng. @Ly và @Dy nhé',
      'Khách ABC đã chuyển khoản 5 triệu. Xử lý giúp anh. @Ly và @Dy nhé',
    ]) {
      for (const key of ['finance', 'sales'] as const) {
        expect(
          detectR2R3ActionIntent(extractCoworkerSegmentInfo(mixedLeadMsg, key).classificationText),
        ).toMatchObject({
          risk: 'R3',
          category: 'money',
        });
      }
    }

    // Tone-mark variant "hoá đơn" matches completed-event context just like "hóa đơn".
    const hoaDonVariantMsg = 'Bên mình đã xuất hoá đơn cho ABC. @Ly kiểm tra công nợ, @Dy gửi email';
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(hoaDonVariantMsg, 'finance').classificationText),
    ).toBeNull();
    expect(
      detectR2R3ActionIntent(extractCoworkerSegmentInfo(hoaDonVariantMsg, 'sales').classificationText),
    ).toMatchObject({
      risk: 'R2',
      category: 'outbound',
    });
  });
});
