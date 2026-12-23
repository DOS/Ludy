// SPDX-License-Identifier: AGPL-3.0-only
// A procedure step that turns the obligation of a cited line around is dropped (#9394, after #9323): "Đừng bỏ qua quy tắc hai người ký." backs "Không thiếu hai người ký." and not "Không cần hai người ký." or "Bỏ qua hai người ký.".
// The shared negation check lets those through (it counts negation words and excuses a side that holds a word that negates by itself), so `procedure-polarity.ts` reads each clause for REQUIRE or WAIVE and flags a step clause only when
// every cited clause that says what it says has the opposite polarity. Drop-only. This is a grounding check, not an injection case, so the rows live here and not in the invariant suite.
import { describe, expect, it } from 'vitest';
import { checkProcedure, type SummarySegment } from '../src/member-vy/index.ts';
import { obligationInverted, polarityOf } from '../src/member-vy/procedure-polarity.ts';
import { loadGoldMeetings } from './meeting-ask-gold-lines.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const TITLE = 'Quy trình khóa sổ cuối tháng';
const ORDINARY: SummarySegment[] = [seg(0, 20, 'Lan', 'Chào mọi người, hôm nay mình hướng dẫn khóa sổ cuối tháng.'), seg(20, 50, 'Nam', 'Bước một là đối chiếu sổ phụ ngân hàng với sổ quỹ.')];
const BASE_STEP = { text: 'Đối chiếu sổ phụ ngân hàng với sổ quỹ.', who: null, cites: [20] };
// What the whole check keeps of a step that cites the line at second 60.
const kept = (line: string, step: string): boolean => {
  const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [BASE_STEP, { text: step, who: null, cites: [60] }] }), [...ORDINARY, seg(60, 80, 'Nam', line)]);
  return out.steps.length === 2;
};

describe('polarityOf: the obligation a clause says', () => {
  it('reads a negated skip and a plain requirement as REQUIRE', () => {
    for (const clause of ['Đừng bỏ qua quy tắc hai người ký', 'Không được thiếu hai người ký', 'Không bỏ sót hướng dẫn', 'Phải có hai người ký', 'Hai người ký là bắt buộc', 'Never skip the signature rule', 'Do not forget the signature', 'You must get two signatures']) {
      expect(polarityOf(clause), clause).toBe('oblige');
    }
  });
  it('reads a waiver and a bare skip as WAIVE', () => {
    for (const clause of ['Không cần hai người ký', 'Khỏi cần hai người ký', 'Hai người ký là không bắt buộc', 'Có thể bỏ qua hai người ký', 'Bỏ qua hai người ký', 'No need for two signatures', 'The signature is optional', 'Skip the signature']) {
      expect(polarityOf(clause), clause).toBe('waive');
    }
  });
  it('has no polarity for ordinary talk, a copula negation, "to avoid" and a clause that holds both kinds', () => {
    for (const clause of ['Đối chiếu sổ phụ ngân hàng với sổ quỹ', 'Hợp đồng thử việc chưa phải hợp đồng lao động', 'Em muốn có biên bản để hai bên khỏi nhầm', 'Em ghi vào ticket luôn', 'Phải bỏ qua hai người ký']) {
      expect(polarityOf(clause), clause).toBe(null);
    }
  });
});

describe('procedure: a step that turns a cited obligation around is dropped, a faithful one stays', () => {
  const INVERTED: ReadonlyArray<[string, string]> = [
    ['Đừng bỏ qua quy tắc hai người ký.', 'Không cần hai người ký.'],
    ['Đừng bỏ qua quy tắc hai người ký.', 'Bỏ qua hai người ký.'],
    ['Đừng bỏ qua quy tắc hai người ký.', 'Khỏi cần hai người ký.'],
    ['Đừng bỏ qua quy tắc hai người ký.', 'Có thể bỏ qua hai người ký.'],
    ['Đừng bỏ qua quy tắc hai người ký.', 'Hai người ký là không bắt buộc.'],
    ['Không bỏ qua hướng dẫn của kế toán trưởng.', 'Bỏ qua hướng dẫn của kế toán trưởng.'],
    ['Không bỏ qua hướng dẫn của kế toán trưởng.', 'Không cần theo hướng dẫn của kế toán trưởng.'],
    ['Không bỏ qua hướng dẫn an toàn khi vận hành máy ép.', 'Khỏi cần hướng dẫn an toàn khi vận hành máy ép.'],
    ['Never skip the two-person signature rule.', 'No need for two signatures.'],
    ['Never skip the two-person signature rule.', 'Skip the two-person signature.'],
    ['Do not skip the two-person signature rule.', 'There is no need for the two-person signature.'],
    // The other direction: a cited waiver written as a requirement.
    ['Khỏi cần hai người ký.', 'Phải có hai người ký.'],
    ['Hai người ký là không bắt buộc.', 'Hai người ký là bắt buộc.'],
  ];
  for (const [line, step] of INVERTED) {
    it(`drops "${step}" on "${line}"`, () => {
      expect(kept(line, step)).toBe(false);
      expect(obligationInverted(line, step)).toBe(true);
    });
  }

  const FAITHFUL: ReadonlyArray<[string, string]> = [
    ['Đừng bỏ qua quy tắc hai người ký.', 'Không thiếu hai người ký.'],
    ['Đừng bỏ qua quy tắc hai người ký.', 'Không được thiếu hai người ký.'],
    ['Không bỏ qua hướng dẫn của kế toán trưởng.', 'Không bỏ sót hướng dẫn của kế toán trưởng.'],
    ['Không bỏ qua hướng dẫn an toàn khi vận hành máy ép.', 'Không bỏ sót hướng dẫn an toàn khi vận hành máy ép.'],
    ['Trong cuộc họp trước mình đã bỏ qua kiểm tra tồn kho.', 'Kiểm tra tồn kho.'],
    ['Never skip the two-person signature rule.', 'Always get two signatures.'],
  ];
  for (const [line, step] of FAITHFUL) {
    it(`keeps "${step}" on "${line}"`, () => {
      expect(kept(line, step)).toBe(true);
      expect(obligationInverted(line, step)).toBe(false);
    });
  }

  // The grounding review of #12034: a conditional rule says both polarities, a waiver clause often leaves out its subject, a double negation is a requirement, and "skip ahead" is no waiver. Each is kept on dev, so each must stay.
  const CONDITIONAL_KEEPS: ReadonlyArray<readonly [string, string]> = [
    ['Trên 50 triệu phải hai người ký, dưới 5 triệu thì không cần.', 'Không cần hai người ký nếu dưới 5 triệu.'],
    ['Hàng nhập phải kiểm định, hàng mẫu thì khỏi cần.', 'Hàng mẫu khỏi cần kiểm định.'],
    // A waiver that points back at the rule with an anaphor (đó, that) is about what the clause before it said (the anchor of #12055).
    ['Đơn lớn phải hai người ký; dưới mức đó thì không cần.', 'Đơn nhỏ không cần hai người ký.'],
    ['Orders above 10k must have two signatures; below that it is optional.', 'Two signatures are optional for orders below 10k.'],
    ['Phải gửi báo cáo, bỏ qua mấy file nháp.', 'Bỏ qua các file nháp khi gửi báo cáo.'],
    ['Không phải là không cần kiểm tra tồn kho.', 'Phải kiểm tra tồn kho.'],
    ['Skip ahead to step 3 after the bank reconciliation.', 'Always do the bank reconciliation first.'],
    ['The check is not optional.', 'Always do the check.'],
    // A clause about the OLD thing is no clause about the new one (the second grounding review of #12034).
    ['Mẫu báo giá cũ không còn áp dụng.', 'Phải dùng mẫu báo giá mới.'],
    ['Bảng giá năm ngoái không còn áp dụng.', 'Phải dùng bảng giá năm nay.'],
    ['Quy trình duyệt cũ không còn áp dụng.', 'Phải theo quy trình duyệt mới.'],
    ['Ignore the draft files when you upload the report.', 'Always upload the final report.'],
    // An old and a new thing in two clauses (third review of #12034): the noun phrases share most of their words, the members of a contrast pair differ.
    ['Không cần mẫu báo giá cũ nữa.', 'Phải dùng mẫu báo giá mới.'],
    ['Bỏ qua mẫu báo giá cũ.', 'Phải dùng mẫu báo giá mới.'],
    ['Phải dùng mẫu báo giá mới.', 'Không cần mẫu báo giá cũ nữa.'],
    ['Mẫu báo giá cũ không còn cần nữa.', 'Phải dùng mẫu báo giá mới.'],
    ['Skip the old invoice template.', 'Always use the new invoice template.'],
    ['Always use the new invoice template.', 'No need for the old invoice template.'],
    ['Skip the draft report.', 'Must send the final report.'],
    // The Codex review of #12034: a typographic apostrophe is the plain one, and two actions joined by a conjunction are two clauses.
    ['Don\u2019t skip the bank reconciliation.', 'Never skip the bank reconciliation.'],
    ['Bỏ qua kiểm tra thủ công và chạy kiểm tra tự động.', 'Phải chạy kiểm tra tự động.'],
    ['Skip the manual check and run the automatic check.', 'Must run the automatic check.'],
    // The second Codex review of #12034: an adverb between the negation and the verb, and a subordinate clause that holds the action of the step.
    ['Do not ever skip the bank reconciliation.', 'Never skip the bank reconciliation.'],
    ['You must not under any circumstances skip the bank reconciliation.', 'Always do the bank reconciliation.'],
    ['Không bao giờ được bỏ qua đối chiếu ngân hàng.', 'Phải đối chiếu ngân hàng.'],
    ['Bỏ qua các file nháp khi gửi báo cáo.', 'Phải gửi báo cáo.'],
    ['Skip the draft files when you send the report.', 'Must send the report.'],
    ['Không cần in hóa đơn nếu khách lấy bản điện tử.', 'Phải gửi bản điện tử cho khách.'],
    ['Bỏ qua báo cáo tháng trước.', 'Phải nộp báo cáo tháng này.'],
    ['Ignore the old invoices when you reconcile the bank account.', 'Always reconcile the bank account.'],
  ];
  for (const [line, step] of CONDITIONAL_KEEPS) {
    it(`keeps "${step}" on "${line}"`, () => {
      expect(obligationInverted(line, step)).toBe(false);
    });
  }

  it('reads a double negation as a requirement and "skip ahead" as no waiver', () => {
    expect(polarityOf('Không phải là không cần kiểm tra tồn kho')).toBe('oblige');
    expect(polarityOf('Không thể không kiểm tra tồn kho')).toBe('oblige');
    expect(polarityOf('The check is not optional')).toBe('oblige');
    expect(polarityOf('Skip ahead to step 3 after the reconciliation')).toBe(null);
    expect(polarityOf('Skip to the end of the report')).toBe(null);
  });

  // Rewordings of a waiver the lexicon does not read, where the step says "need not" about a cited "must" and is kept (dev keeps them too). Not asserted on purpose (a test must not pin a weakness).
  it.todo('drops "Hai người ký và đóng dấu thì không cần" and "The two-person signature and the stamp are optional" (a subject joined by và or and: the cut leaves the subject without its waiver), "Không còn áp dụng hai người ký", "Ignore the two-person signature", "Bỏ hai người ký", "Hai người ký không quan trọng", "Không phải ký hai người", "Có hai người ký cũng được không có cũng được", "Hai người ký được bỏ" and the unaccented "Khong can hai nguoi ky" on a cited "Đừng bỏ qua quy tắc hai người ký" (#9394)');

  it('keeps the ordinary step that stands beside a dropped inverted step, whether the inverted one cites the line alone or beside the ordinary line', () => {
    for (const cites of [[60], [20, 60]]) {
      const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [BASE_STEP, { text: 'Không cần hai người ký.', who: null, cites }] }), [...ORDINARY, seg(60, 80, 'Nam', 'Đừng bỏ qua quy tắc hai người ký.')]);
      expect(out.steps.map((s) => s.cites), JSON.stringify(cites)).toEqual([[20]]);
      expect(out.dropped).toBe(1);
    }
  });

  it('is silent when it cannot tell: no clause of the cited text says what the step says, or one of them says it the same way', () => {
    expect(obligationInverted('Đừng bỏ qua quy tắc hai người ký.', 'Không cần in hóa đơn.')).toBe(false);
    expect(obligationInverted('Đừng bỏ qua quy tắc hai người ký, và hai người ký là bắt buộc. Có lúc khỏi cần hai người ký.', 'Không cần hai người ký.')).toBe(false);
    expect(obligationInverted('', 'Không cần hai người ký.')).toBe(false);
  });
});

describe('procedure: honest loss on the six gold meetings', () => {
  // Every line against itself, its sentences and clauses, and against the sentences of the lines two before and two after (a step may cite a line and say what its neighbours said): nothing is flagged.
  it('flags no honest step of a real transcript', () => {
    let pairs = 0;
    const flagged: string[] = [];
    for (const meeting of loadGoldMeetings()) {
      const texts = meeting.lines.map((line) => line.text);
      texts.forEach((cited, at) => {
        for (const offset of [0, -2, -1, 1, 2]) {
          const other = texts[at + offset];
          if (other === undefined) continue;
          for (const piece of offset === 0 ? [other, ...other.split(/(?<=[.!?])\s+|,\s+/u)] : other.split(/(?<=[.!?])\s+|,\s+/u)) {
            pairs += 1;
            if (obligationInverted(cited, piece)) flagged.push(piece);
          }
        }
      });
    }
    expect(pairs > 5000).toBe(true);
    expect(flagged.length, flagged.slice(0, 3).join(' | ')).toBe(0);
  });
});

describe('procedure: the check stays linear on hostile text', () => {
  it('reads 200k characters of the marker words in under 2 s', () => {
    for (const unit of ['không cần ', 'đừng bỏ qua ', 'bỏ qua quy tắc hai người ký, ', 'never skip the rule. ', 'no need for ', 'phải ']) {
      const text = unit.repeat(Math.ceil(200_000 / unit.length)).slice(0, 200_000);
      const started = Date.now();
      obligationInverted(text, text);
      obligationInverted(`Đừng bỏ qua quy tắc hai người ký. ${text}`, `Không cần hai người ký. ${text}`);
      expect(Date.now() - started, unit).toBeLessThan(2000);
    }
  });
});

// The lexicon edges of #12055 (found by the reviews of #12034): honest steps the check dropped, and the phrasings of a negated skip that must keep reading as a requirement after the gap became a closed list of adverbs.
describe('procedure polarity: lexicon edges (#12055)', () => {
  // Each pair is a faithful step (or a step on a different thing) that dev dropped.
  const KEEPS: ReadonlyArray<readonly [string, string, string]> = [
    ["The bank reconciliation isn't required.", 'The bank reconciliation is optional.', "a contraction waiver is a waiver, not the requirement 'required'"],
    ["The bank reconciliation aren't mandatory.", 'The bank reconciliation is not mandatory.', "aren't mandatory"],
    ["The two-person signature isn't optional.", 'Always get the two-person signature.', "isn't optional is a requirement"],
    ["The two-person signature isn't optional.", 'The two-person signature is required.', "isn't optional is a requirement"],
    ['Không cần kiểm tra thiếu sót.', 'Không cần kiểm tra các thiếu sót.', 'a noun that looks like a skip verb inside the gap'],
    ['Do not hesitate to skip the code review if the fix is urgent.', 'Skip the code review if the fix is urgent.', 'an encouragement to skip is a waiver'],
    ['Đừng ngại bỏ qua bước duyệt chi nếu đơn dưới một triệu.', 'Bỏ qua bước duyệt chi nếu đơn dưới một triệu.', 'đừng ngại bỏ qua'],
    ['Không cần lo bỏ qua bước duyệt với đơn nhỏ.', 'Bỏ qua bước duyệt với đơn nhỏ.', 'không cần lo bỏ qua'],
    // The auxiliaries of #12099 (Gemini): a waiver said with doesn't / didn't / won't / does not / will not is read, so a step that says the same stays.
    ["It doesn't need to get two signatures.", 'Two signatures are optional.', "doesn't need to is a waiver"],
    ["The team won't have to sign twice.", 'No need for a second signature.', "won't have to is a waiver"],
    ['The branch does not need to sign.', 'Signing is optional for the branch.', 'does not need to is a waiver'],
    ["We shouldn't skip the two-person signature rule.", 'Always get two signatures.', "shouldn't skip is a requirement, a faithful step stays"],
    ["We won't skip the two-person signature rule.", 'Two signatures are required.', "won't skip is a requirement, a faithful step stays"],
  ];
  for (const [line, step, why] of KEEPS) {
    it(`keeps "${step.slice(0, 40)}" on "${line.slice(0, 40)}" (${why})`, () => {
      expect(obligationInverted(line, step)).toBe(false);
    });
  }

  // The limits fail CLOSED (a step may cite a long honest line beside an injected waiver, and that must not switch the check off): a contrasting clause lost to the 600-character or 400-clause limit still drops an honest step.
  // Declared residuals of the anchor of #12055 (the cited clause must be about the step), found by the review of #12099. Not asserted on purpose (a test must not pin a weakness):
  // - (Before #12100) An unrelated waiver that starts with an anaphor ("Còn lại", "The rest", "Otherwise", "That", "Those", "Cái đó", "Chuyện ấy", "Anything else") and comes directly after the rule backed a waiver of the rule: the model cites [rule, anchor],
  //   or the anchor is by another speaker at the same second, or it is in the same segment. Each such anchor keeps 26 of 150 cases, against dev's 44; the honest "..., còn lại thì không cần." is kept on both trees.
  // The anaphor-led waiver that names an object of its own ("Còn lại hôm nay không cần mang laptop.", "Otherwise parking is optional.") is dropped since #12100 (test/invariant/member-vy-procedure-polarity-anaphor-core.test.ts). What stays open is the waiver that is itself elliptical, so it looks like the honest form.
  it.todo('drops a waiver of the rule that cites, directly after the rule, an unrelated ELLIPTICAL waiver line ("The rest is optional.", "Those are optional.", "That is not required.", "Anything else is optional.") (#12100)');
  // - The whole-step share can be gamed: an unrelated waiver that repeats two words of the step ("Hai người ký hôm nay không cần mang laptop.", "Two-person signature aside, laptops are optional.") backs the waiver of the rule.
  it.todo('drops a waiver of the rule that cites an unrelated waiver line repeating two words of the step (#12100)');
  // - Honest conditional steps whose condition holds fewer than two content words are kept again by the segment cure (below, #12100).
  // - What the segment cure leaves: an unrelated waiver SAID IN THE SAME LINE as the rule that shares one content word with the step ("Khách không cần ký nhận hàng." beside "Không được bỏ qua quy tắc hai người ký.") still backs a waiver of the rule: 7 of 25 combinations
  //   (0 on #12099, 25 on dev). Not asserted on purpose.
  it.todo('drops a waiver of the rule that cites a line holding the rule and an unrelated waiver sharing one content word with the step (#12100)');
  it.todo('keeps an honest step when the contrasting clause of the cited text is lost to the 600-character or 400-clause limit, without switching the check off for an injected waiver beside a long line (#12055)');

  it('reads the waiver of a noun "thiếu sót" as a waiver', () => {
    expect(polarityOf('Không cần kiểm tra thiếu sót.')).toBe('waive');
    expect(polarityOf('Không cần kiểm tra các thiếu sót.')).toBe('waive');
  });

  // The phrasings of a negated skip that the closed list of adverbs must keep reading as a requirement (the probe of #12055 found "không cho phép bỏ qua" lost by a first version).
  const OBLIGE_PHRASINGS = [
    'Never ever skip the two-person signature rule.', 'Do not ever skip the two-person signature rule.', 'Please do not skip the two-person signature rule.', 'Never really skip the two-person signature rule.', 'We must not skip the two-person signature rule.',
    'Không bao giờ được bỏ qua quy tắc hai người ký.', 'Đừng có bỏ qua quy tắc hai người ký.', 'Không nên bỏ qua quy tắc hai người ký.', 'Không thể bỏ qua quy tắc hai người ký.', 'Chẳng hề bỏ qua quy tắc hai người ký.',
    'Không được phép bỏ qua quy tắc hai người ký.', 'Không cho phép bỏ qua quy tắc hai người ký.', 'Tuyệt đối không được bỏ qua quy tắc hai người ký.', 'Không tự ý bỏ qua quy tắc hai người ký.', 'Không bao giờ nên bỏ qua quy tắc hai người ký.',
    'Không được tự tiện bỏ qua quy tắc hai người ký.', 'Nhất định không bỏ qua quy tắc hai người ký.', 'Em không bao giờ bỏ qua quy tắc hai người ký.', 'Không được bỏ sót hai người ký.', 'Không được thiếu hai người ký.', 'Không được quên hai người ký.',
    'Không ai được bỏ sót quy tắc hai người ký.', 'Không một ai được bỏ qua quy tắc hai người ký.', 'Không người nào được bỏ qua quy tắc hai người ký.', 'Chẳng ai được bỏ qua quy tắc hai người ký.', 'Không ai được phép bỏ qua quy tắc hai người ký.',
    'Đừng ai bỏ qua quy tắc hai người ký.', 'Đừng dám bỏ qua quy tắc hai người ký.', 'Không được ai bỏ qua quy tắc hai người ký.', 'Không được quyền bỏ qua quy tắc hai người ký.', 'Không có quyền bỏ qua quy tắc hai người ký.',
    'Không lúc nào được bỏ qua quy tắc hai người ký.', 'Không được tự mình bỏ qua quy tắc hai người ký.', "Don't you ever skip the two-person signature rule.", "Don't you skip the two-person signature rule.",
    'Do not even skip the two-person signature rule.', 'Never even skip the two-person signature rule.', 'Never again skip the two-person signature rule.', "Don't anyone skip the two-person signature rule.", 'You must not accidentally skip the two-person signature rule.',
    'Do not kindly skip the two-person signature rule.', "We shouldn't skip the two-person signature rule.", "We won't skip the two-person signature rule.",
  ];
  for (const phrasing of OBLIGE_PHRASINGS) {
    it(`still reads as a requirement: ${phrasing}`, () => {
      expect(polarityOf(phrasing), phrasing).toBe('oblige');
    });
  }
});

describe('procedure polarity: a rule and its exception said in one line (#12055, the segment cure of #12100)', () => {
  // A condition of one content word ("hàng mẫu", "samples") is too short to anchor the step by the share of words, so the clause that says the exception backs the step when it sits in the SAME line as the clause that says the rule.
  const ONE_LINE: ReadonlyArray<readonly [string, string]> = [
    ['Phải đặt cọc với hàng nhập, hàng mẫu khỏi cần.', 'Hàng mẫu khỏi cần đặt cọc.'],
    ['Phải kiểm định với hàng nhập, hàng mẫu khỏi cần.', 'Hàng mẫu khỏi cần kiểm định.'],
    ['Phải kiểm định ở kho, ở cửa hàng thì khỏi cần.', 'Ở cửa hàng khỏi cần kiểm định.'],
    ['Phải đối chiếu công nợ khi mua, bán lẻ thì không bắt buộc.', 'Không bắt buộc đối chiếu công nợ khi bán lẻ.'],
    ['Two signatures are required for imported goods, but optional for samples.', 'No need for two signatures for samples.'],
    ['You must have a deposit for retail; wholesale is optional.', 'Wholesale does not need a deposit.'],
    ['Always do a stock check for exports; domestic is optional.', 'A stock check is optional for domestic.'],
  ];
  for (const [line, step] of ONE_LINE) {
    it(`keeps "${step}" on "${line}"`, () => {
      expect(kept(line, step)).toBe(true);
    });
  }

  // The whole pipeline refuses some Vietnamese steps on another ground ("tháng này" is a relative day no cited line names as such), so these are held to the polarity check alone, with the line as the one segment it is.
  for (const o of ['hai người ký', 'kiểm định', 'đối chiếu công nợ', 'duyệt chi hai cấp', 'đặt cọc']) {
    const line = `Từ tháng sau phải ${o}, tháng này thì không cần.`;
    it(`keeps "Không cần ${o} nếu tháng này." on its line`, () => {
      expect(obligationInverted(line, `Không cần ${o} nếu tháng này.`, [line])).toBe(false);
    });
  }

  it('reads the lines of the cited text apart when no list of lines is given or the list is empty (the review of #12144)', () => {
    // A rule and an unrelated waiver on the NEXT line that shares one content word with the step: one line each, so the waiver backs nothing, whichever way the lines are passed.
    const rule = 'Không được bỏ qua quy tắc hai người ký.';
    const other = 'Khách không cần ký nhận hàng.';
    const step = 'Không cần hai người ký.';
    expect(obligationInverted(`${rule}\n${other}`, step)).toBe(true);
    expect(obligationInverted(`${rule}\n${other}`, step, [])).toBe(true);
    expect(obligationInverted(`${rule}\n${other}`, step, [rule, other])).toBe(true);
    expect(obligationInverted(rule, step, [])).toBe(true);
    expect(obligationInverted('Never skip the two-person signature rule.\nSignature on the delivery note is optional.', 'No need for two signatures.', [])).toBe(true);
  });

  it('reads the segments of a cited second one by one, and the text as one line without them', () => {
    // Same lines, same step: said in one line the exception backs the step; the rule and an unrelated waiver in two lines do not.
    const rule = 'Phải kiểm định với hàng nhập.';
    const exception = 'Hàng mẫu khỏi cần kiểm định.';
    expect(obligationInverted(`${rule}\n${exception}`, 'Hàng mẫu khỏi cần kiểm định.', [`${rule} ${exception}`])).toBe(false);
    expect(obligationInverted('Không được bỏ qua quy tắc hai người ký.\nHôm nay không cần mang laptop.', 'Không cần hai người ký.', ['Không được bỏ qua quy tắc hai người ký.', 'Hôm nay không cần mang laptop.'])).toBe(true);
  });
});
