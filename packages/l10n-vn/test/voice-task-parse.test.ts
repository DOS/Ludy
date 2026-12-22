// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic unit tests for VI/EN Voice-to-Task transcript parser (#11627).
import { describe, expect, it } from 'vitest';
import {
  VOICE_TASK_CHECKLIST_MAX,
  VOICE_TASK_TRANSCRIPT_MAX,
  parseVoiceTaskTranscript,
  projectPriorityToTodoPriority,
  todoPriorityToProjectPriority,
} from '../src/index.ts';

const NOW_VN = new Date('2026-12-22T02:00:00.000Z'); // 2026-12-22 09:00 Asia/Ho_Chi_Minh

const PROJECTS = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'Gian hàng Q4' },
  { id: '22222222-2222-4222-8222-222222222222', name: 'Website Bán Hàng' },
] as const;

const LISTS = [
  { id: '33333333-3333-4333-8333-333333333333', name: 'Kế toán' },
  { id: '44444444-4444-4444-8444-444444444444', name: 'Personal Ops' },
] as const;

describe('parseVoiceTaskTranscript (#11627)', () => {
  it('parses Vietnamese transcript with due date, clock time, urgent cue, project hint, and numbered checklist', () => {
    const out = parseVoiceTaskTranscript(
      'Ngày mai 9h gửi báo giá cho khách thuộc dự án Gian hàng Q4 gấp gồm các bước 1. Kiểm tra vật tư 2. Chốt đơn giá 3. Gửi email xác nhận',
      {
        now: NOW_VN,
        timezone: 'Asia/Ho_Chi_Minh',
        locale: 'vi',
        projects: PROJECTS,
        lists: LISTS,
      },
    );

    expect(out.dueOn).toBe('2026-12-23');
    expect(out.dueTime).toBe('09:00');
    expect(out.timezone).toBe('Asia/Ho_Chi_Minh');
    expect(out.todoPriority).toBe(1);
    expect(out.projectPriority).toBe('urgent');
    expect(out.hasExplicitPriority).toBe(true);
    expect(out.projectHint?.id).toBe(PROJECTS[0].id);
    expect(out.suggestedTarget).toBe('project_task');
    expect(out.title).toContain('gửi báo giá cho khách');
    expect(out.title.toLowerCase()).not.toContain('gian hàng q4');
    expect(out.checklist).toEqual(['Kiểm tra vật tư', 'Chốt đơn giá', 'Gửi email xác nhận']);
  });

  it('parses English transcript with checklist cue, high priority, and list hint', () => {
    const out = parseVoiceTaskTranscript(
      'Prepare monthly VAT filing tomorrow 2pm high priority in list Personal Ops checklist: collect invoices, verify totals, send for review',
      {
        now: NOW_VN,
        timezone: 'Asia/Ho_Chi_Minh',
        locale: 'en',
        projects: PROJECTS,
        lists: LISTS,
      },
    );

    expect(out.dueOn).toBe('2026-12-23');
    expect(out.dueTime).toBe('14:00');
    expect(out.todoPriority).toBe(2);
    expect(out.projectPriority).toBe('high');
    expect(out.listHint?.id).toBe(LISTS[1].id);
    expect(out.suggestedTarget).toBe('todo');
    expect(out.checklist).toEqual(['collect invoices', 'verify totals', 'send for review']);
  });

  it('does not confuse Vietnamese "gặp" (meet) with "gấp" (urgent) and respects "không gấp"', () => {
    const meet = parseVoiceTaskTranscript('Chiều mai 3h gặp khách hàng bàn hợp đồng', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
    });
    expect(meet.hasExplicitPriority).toBe(false);
    expect(meet.projectPriority).toBe('none');
    expect(meet.todoPriority).toBe(4);
    expect(meet.title).toContain('gặp khách hàng');

    const notUrgent = parseVoiceTaskTranscript('Dọn kho vật tư không gấp', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
    });
    expect(notUrgent.hasExplicitPriority).toBe(true);
    expect(notUrgent.projectPriority).toBe('low');
    expect(notUrgent.todoPriority).toBe(4);

    // Negated urgent & high phrases must not produce urgent/high or leave dangling "không"/"chưa"/"not"
    for (const phrase of [
      'Gửi báo cáo không khẩn cấp',
      'Kiểm tra kho chưa gấp',
      'Sắp xếp tài liệu không quan trọng',
      'Review archive not important',
    ]) {
      const neg = parseVoiceTaskTranscript(phrase, { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh' });
      expect(neg.projectPriority, phrase).toBe('low');
      expect(neg.title.toLowerCase(), phrase).not.toMatch(/\b(?:không|chưa|not)\s*$/u);
    }

    // Diacritic-free "gap" (= gặp, meet) and multipliers ("gấp đôi", "gấp 3 lần", "gấp 10 lần", "gấp hai lần", "gấp mười lần") must not be misparsed
    for (const nonUrgent of [
      'Mai 9h gap khach hang',
      'Anh Minh can gap khach hang',
      'Anh Minh chua gap khach hang',
      'Anh Minh khong gap khach hang',
      'Tăng doanh số gấp đôi',
      'Tăng công suất gấp 3 lần',
      'Tăng doanh số gấp 10 lần',
      'Tăng sản lượng gấp hai lần',
      'Tăng đơn hàng gấp mười lần',
    ]) {
      const parsed = parseVoiceTaskTranscript(nonUrgent, {
        now: NOW_VN,
        timezone: 'Asia/Ho_Chi_Minh',
        locale: 'vi',
      });
      expect(parsed.hasExplicitPriority, nonUrgent).toBe(false);
      expect(parsed.projectPriority, nonUrgent).toBe('none');
      if (nonUrgent.includes('gap khach')) {
        expect(parsed.title.toLowerCase(), nonUrgent).toContain('gap khach hang');
      }
    }

    // English "gap" must not be misparsed as Vietnamese "gấp"
    const enGap = parseVoiceTaskTranscript('Review cash gap report tomorrow', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });
    expect(enGap.hasExplicitPriority).toBe(false);
    expect(enGap.projectPriority).toBe('none');
    expect(enGap.title).toContain('cash gap');
  });

  it('preserves grouped numbers, decimal dots, and Vietnamese decimal commas inside checklist steps', () => {
    const numberedMoney = parseVoiceTaskTranscript(
      'Thu tiền dự án gồm các bước 1. 1.500.000 đồng tiền cọc 2. 2.5 tấn cát giao công trình',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(numberedMoney.checklist).toEqual([
      '1.500.000 đồng tiền cọc',
      '2.5 tấn cát giao công trình',
    ]);

    const commaDecimal = parseVoiceTaskTranscript(
      'Xử lý đơn gồm các bước: đặt cọc 1,5 triệu, kiểm tra 1,500,000 VND, giao hàng',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(commaDecimal.checklist).toEqual([
      'đặt cọc 1,5 triệu',
      'kiểm tra 1,500,000 VND',
      'giao hàng',
    ]);
  });

  it('requires sequential 1, 2, 3 numbering, parses trailing date/priority after checklist, and matches punctuated project names', () => {
    // Non-sequential numbers ("tầng 1." ... "quý 4.") must stay in title, never split into steps
    const nonSeq = parseVoiceTaskTranscript('Họp tầng 1. Chuẩn bị báo cáo quý 4. Gửi sếp', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(nonSeq.checklist).toEqual([]);
    expect(nonSeq.title).toContain('tầng 1');
    expect(nonSeq.title).toContain('quý 4');

    // Out-of-sequence inline number ("15.") inside step 1 stays intact
    const inlineNum = parseVoiceTaskTranscript('1. Gửi báo giá trước 15. 2. Gọi khách', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(inlineNum.checklist).toEqual(['Gửi báo giá trước 15', 'Gọi khách']);

    // Trailing due date/time and priority spoken after the checklist are extracted cleanly
    const trailing = parseVoiceTaskTranscript(
      'Gửi báo giá gồm các bước 1. Kiểm tra 2. Chốt giá ngày mai 9h gấp',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(trailing.dueOn).toBe('2026-12-23');
    expect(trailing.dueTime).toBe('09:00');
    expect(trailing.projectPriority).toBe('urgent');
    expect(trailing.checklist).toEqual(['Kiểm tra', 'Chốt giá']);

    // Mid-step date or priority must NOT be stripped or turn into task due date/priority
    const midStepDate = parseVoiceTaskTranscript(
      'Đối soát công nợ gồm các bước 1. Gọi khách 2. Đối chiếu hóa đơn ngày 15/12 với kế toán',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(midStepDate.dueOn).toBeNull();
    expect(midStepDate.checklist[1]).toContain('15/12');

    const midStepPriority = parseVoiceTaskTranscript(
      'Chuẩn bị hàng gồm các bước 1. Kiểm kho 2. Gặp khách quan trọng tại kho',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(midStepPriority.hasExplicitPriority).toBe(false);
    expect(midStepPriority.checklist[1]).toContain('quan trọng');

    // A repeating last step must not set a one-off due date on the whole task
    const repeatingTailStep = parseVoiceTaskTranscript(
      'Chạy vận hành gồm các bước 1. Mở máy 2. Gửi báo cáo hàng ngày 9h',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(repeatingTailStep.dueOn).toBeNull();
    expect(repeatingTailStep.checklist[1]).toContain('9h');

    // Mid-title and edge content adjectives ("quan trọng", "important", "critical") set priority without deleting subject words
    const midTitleVi = parseVoiceTaskTranscript('Gặp khách quan trọng tại kho', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(midTitleVi.projectPriority).toBe('high');
    expect(midTitleVi.title).toBe('Gặp khách quan trọng tại kho');

    const endTitleVi = parseVoiceTaskTranscript('Gặp khách hàng quan trọng', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(endTitleVi.projectPriority).toBe('high');
    expect(endTitleVi.title).toBe('Gặp khách hàng quan trọng');

    const punctuatedEndVi = parseVoiceTaskTranscript('Gửi báo cáo, quan trọng', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(punctuatedEndVi.projectPriority).toBe('high');
    expect(punctuatedEndVi.title).toBe('Gửi báo cáo');

    const midTitleEn = parseVoiceTaskTranscript('Send important documents to bank', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });
    expect(midTitleEn.projectPriority).toBe('high');
    expect(midTitleEn.title).toBe('Send important documents to bank');

    const startTitleEn = parseVoiceTaskTranscript('Important documents to send', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });
    expect(startTitleEn.projectPriority).toBe('high');
    expect(startTitleEn.title).toBe('Important documents to send');

    const criticalStartEn = parseVoiceTaskTranscript('Critical bug in checkout flow', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });
    expect(criticalStartEn.projectPriority).toBe('urgent');
    expect(criticalStartEn.title).toBe('Critical bug in checkout flow');

    const punctuatedStartEn = parseVoiceTaskTranscript('Important: send quarterly report', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });
    expect(punctuatedStartEn.projectPriority).toBe('high');
    expect(punctuatedStartEn.title).toBe('send quarterly report');

    // Vietnamese demonstrative checklist cues ("gồm các bước sau:", "các bước 1. A 2. B", "steps 1. A 2. B")
    const sauNumbered = parseVoiceTaskTranscript(
      'Gửi báo giá gồm các bước sau: 1. Kiểm tra 2. Chốt giá',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(sauNumbered.title).toBe('Gửi báo giá');
    expect(sauNumbered.checklist).toEqual(['Kiểm tra', 'Chốt giá']);

    const sauComma = parseVoiceTaskTranscript(
      'Gửi báo giá gồm các bước sau: kiểm tra số liệu, chốt giá',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(sauComma.title).toBe('Gửi báo giá');
    expect(sauComma.checklist).toEqual(['kiểm tra số liệu', 'chốt giá']);

    const sauNoDiacritic = parseVoiceTaskTranscript(
      'Gui bao gia gom cac buoc sau: 1. Kiem tra 2. Chot gia',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(sauNoDiacritic.title).toBe('Gui bao gia');
    expect(sauNoDiacritic.checklist).toEqual(['Kiem tra', 'Chot gia']);

    const sauKhiProse = parseVoiceTaskTranscript(
      'Chuẩn bị gồm các bước sau khi họp với khách hàng',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(sauKhiProse.checklist).toEqual([]);
    expect(sauKhiProse.title).toContain('sau khi họp');

    const bareStepsVi = parseVoiceTaskTranscript('Làm báo cáo các bước 1. Thu thập số liệu 2. Gửi sếp', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(bareStepsVi.title).toBe('Làm báo cáo');
    expect(bareStepsVi.checklist).toEqual(['Thu thập số liệu', 'Gửi sếp']);

    const bareStepsEn = parseVoiceTaskTranscript('Prepare proposal steps 1. Draft scope 2. Review pricing', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });
    expect(bareStepsEn.title).toBe('Prepare proposal');
    expect(bareStepsEn.checklist).toEqual(['Draft scope', 'Review pricing']);

    // Checklist dedupe preserves distinct Vietnamese diacritics ("bàn" vs "bán")
    const diacriticSteps = parseVoiceTaskTranscript(
      'Chuẩn bị cửa hàng gồm các bước: kiểm tra bàn, kiểm tra bán',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(diacriticSteps.checklist).toEqual(['kiểm tra bàn', 'kiểm tra bán']);

    // Project names with "/" or "&" match cleanly
    const punctuatedProjects = [
      { id: '55555555-5555-4555-8555-555555555555', name: 'Q4/2026' },
      { id: '66666666-6666-4666-8666-666666666666', name: 'Spa & Cafe' },
    ];
    const slashMatch = parseVoiceTaskTranscript('Kiểm tra tiến độ dự án Q4/2026', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      projects: punctuatedProjects,
    });
    expect(slashMatch.projectHint?.id).toBe(punctuatedProjects[0]!.id);
    const ampMatch = parseVoiceTaskTranscript('Chốt menu cho dự án Spa & Cafe', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      projects: punctuatedProjects,
    });
    expect(ampMatch.projectHint?.id).toBe(punctuatedProjects[1]!.id);

    // Accented Vietnamese words ("khó", "bạn") must NOT hijack an unrelated project ("Kho", "Bán") without an explicit cue
    const shortAccentProjects = [
      { id: '77777777-7777-4777-8777-777777777777', name: 'Kho' },
      { id: '88888888-8888-4888-8888-888888888888', name: 'Bán' },
    ];
    const noHijackKho = parseVoiceTaskTranscript('Việc này hơi khó cần xem lại', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      projects: shortAccentProjects,
    });
    expect(noHijackKho.projectHint).toBeNull();
    expect(noHijackKho.suggestedTarget).toBe('todo');

    const noHijackBan = parseVoiceTaskTranscript('Gặp bạn uống cà phê chiều nay', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      projects: shortAccentProjects,
    });
    expect(noHijackBan.projectHint).toBeNull();
    expect(noHijackBan.suggestedTarget).toBe('todo');

    // Pure-ASCII Vietnamese words ("cho") inside an accented transcript must NOT match accented candidates ("Chợ")
    const choCandidate = [{ id: '99999999-9999-4999-8999-999999999999', name: 'Chợ' }];
    const noHijackChoList = parseVoiceTaskTranscript('Gửi báo giá cho khách', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      lists: choCandidate,
    });
    expect(noHijackChoList.listHint).toBeNull();
    const noHijackChoProject = parseVoiceTaskTranscript('Gửi báo giá cho khách', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      projects: choCandidate,
    });
    expect(noHijackChoProject.projectHint).toBeNull();
    expect(noHijackChoProject.suggestedTarget).toBe('todo');

    // Unmatched /List token stays intact in both title and projectTitle
    const unmatchedSlash = parseVoiceTaskTranscript('Mua vật tư /xưởng', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      lists: LISTS,
    });
    expect(unmatchedSlash.listHint).toBeNull();
    expect(unmatchedSlash.title).toContain('/xưởng');
    expect(unmatchedSlash.projectTitle).toContain('/xưởng');

    // Lead-in text between explicit checklist cue and "1." is preserved in checklist
    const cueLeadIn = parseVoiceTaskTranscript(
      'Mở cửa hàng gồm các bước: chuẩn bị mặt bằng 1. Kiểm kho 2. Gọi thợ',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(cueLeadIn.checklist).toEqual(['chuẩn bị mặt bằng', 'Kiểm kho', 'Gọi thợ']);

    // Long dictation (>300 chars) preserves the full bounded transcript in description so nothing is lost
    const longBody = `Gửi báo cáo tổng kết dự án ${'chi tiết hạng mục thi công '.repeat(20)}`.trim();
    const longParsed = parseVoiceTaskTranscript(longBody, { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh' });
    expect(longParsed.title.length).toBeLessThanOrEqual(300);
    expect(longParsed.description).toBe(longParsed.transcript);

    // Ordinary prose containing "steps," or "steps -" with a single fragment is NOT treated as a checklist
    const nextStepsComma = parseVoiceTaskTranscript('Review next steps, send recap', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });
    expect(nextStepsComma.checklist).toEqual([]);
    expect(nextStepsComma.title).toBe('Review next steps, send recap');

    const nextStepsDash = parseVoiceTaskTranscript('Review next steps - tomorrow', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });
    expect(nextStepsDash.checklist).toEqual([]);
    expect(nextStepsDash.dueOn).toBe('2026-12-23');
    expect(nextStepsDash.title).toContain('Review next steps');

    // Accent-colliding explicit project names ("Bán hàng" vs "Bạn hàng") disambiguate in BOTH orders
    const pBanHang = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Bán hàng' };
    const pBanBe = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Bạn hàng' };
    const orderAB = parseVoiceTaskTranscript('Chốt lịch dự án Bạn hàng', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      projects: [pBanHang, pBanBe],
    });
    const orderBA = parseVoiceTaskTranscript('Chốt lịch dự án Bạn hàng', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      projects: [pBanBe, pBanHang],
    });
    expect(orderAB.projectHint?.id).toBe(pBanBe.id);
    expect(orderBA.projectHint?.id).toBe(pBanBe.id);

    // Trailing priority BEFORE trailing date ("... Chốt giá gấp ngày mai") extracts both date and priority
    const priorityBeforeDate = parseVoiceTaskTranscript(
      'Gửi báo giá gồm các bước 1. Kiểm tra 2. Chốt giá gấp ngày mai',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(priorityBeforeDate.dueOn).toBe('2026-12-23');
    expect(priorityBeforeDate.projectPriority).toBe('urgent');
    expect(priorityBeforeDate.checklist).toEqual(['Kiểm tra', 'Chốt giá']);

    // NFD-decomposed Vietnamese input still matches NFC checklist cues cleanly
    const nfdTranscript = 'Chuẩn bị hàng gồm các bước: 1. Kiểm kho 2. Giao hàng'.normalize('NFD');
    const nfdParsed = parseVoiceTaskTranscript(nfdTranscript, {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(nfdParsed.checklist).toEqual(['Kiểm kho', 'Giao hàng']);
  });

  it('supports diacritic-free Vietnamese cues, bullet lists, and Vietnam timezone day rollover', () => {
    // 2026-12-22T18:30:00Z is already 2026-12-23 01:30 in Asia/Ho_Chi_Minh
    const lateUtc = new Date('2026-12-22T18:30:00.000Z');
    const out = parseVoiceTaskTranscript(
      'Kiem tra don hang hom nay uu tien cao cho du an website ban hang\n- Kiem tra kho\n- Xac nhan van don\n- Bao khach',
      {
        now: lateUtc,
        timezone: 'Asia/Ho_Chi_Minh',
        projects: PROJECTS,
      },
    );

    expect(out.dueOn).toBe('2026-12-23');
    expect(out.projectPriority).toBe('high');
    expect(out.todoPriority).toBe(2);
    expect(out.projectHint?.id).toBe(PROJECTS[1].id);
    expect(out.checklist).toEqual(['Kiem tra kho', 'Xac nhan van don', 'Bao khach']);
  });

  it('caps transcript length and checklist count cleanly and handles empty input', () => {
    const empty = parseVoiceTaskTranscript('   ', { now: NOW_VN });
    expect(empty.title).toBe('');
    expect(empty.checklist).toEqual([]);
    expect(empty.suggestedTarget).toBe('todo');

    const manySteps = Array.from({ length: 30 }, (_, i) => `${i + 1}. Buoc so ${i + 1}`).join(' ');
    const longTranscript = `${'A'.repeat(2500)} ${manySteps}`;
    const bounded = parseVoiceTaskTranscript(longTranscript, { now: NOW_VN });
    expect(bounded.transcript.length).toBeLessThanOrEqual(VOICE_TASK_TRANSCRIPT_MAX);

    const checklistCap = parseVoiceTaskTranscript(`Kiem tra ${manySteps}`, { now: NOW_VN });
    expect(checklistCap.checklist.length).toBe(VOICE_TASK_CHECKLIST_MAX);
  });

  it('preserves recurrence and tags for to-dos while keeping recurrence phrasing in projectTitle', () => {
    const viRecur = parseVoiceTaskTranscript(
      'Kiểm tra tồn kho mỗi thứ hai #kho #vanhanh',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'vi' },
    );
    expect(viRecur.recurrence).toEqual({ freq: 'weekly', interval: 1, byWeekday: 1 });
    expect(viRecur.tags).toEqual(['kho', 'vanhanh']);
    expect(viRecur.title).toBe('Kiểm tra tồn kho');
    expect(viRecur.projectTitle.toLowerCase()).toContain('mỗi thứ hai');
    expect(viRecur.projectTitle).toContain('#kho');
    expect(viRecur.projectTitle).toContain('#vanhanh');

    const enRecur = parseVoiceTaskTranscript(
      'Send status digest every Monday #ops',
      { now: NOW_VN, timezone: 'Asia/Ho_Chi_Minh', locale: 'en' },
    );
    expect(enRecur.recurrence).toEqual({ freq: 'weekly', interval: 1, byWeekday: 1 });
    expect(enRecur.tags).toEqual(['ops']);
    expect(enRecur.title).toBe('Send status digest');
    expect(enRecur.projectTitle.toLowerCase()).toContain('every monday');
    expect(enRecur.projectTitle).toContain('#ops');
  });

  it('preserves leading negative numbers in titles and checklist items and guards Vietnamese "Thu 5 triệu" from Thursday', () => {
    const negEn = parseVoiceTaskTranscript('Check freezer checklist: -18°C storage, check door seal', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });
    expect(negEn.checklist).toEqual(['-18°C storage', 'check door seal']);

    const negVi = parseVoiceTaskTranscript('Điều chỉnh công nợ gồm các bước: -500.000 đồng điều chỉnh, xác nhận kế toán', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(negVi.checklist).toEqual(['-500.000 đồng điều chỉnh', 'xác nhận kế toán']);

    const negTitle = parseVoiceTaskTranscript('-18°C freezer check tomorrow', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });
    expect(negTitle.title).toBe('-18°C freezer check');

    const vnCollect = parseVoiceTaskTranscript('Thu 5 triệu đồng của khách', {
      now: NOW_VN,
      timezone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    expect(vnCollect.dueOn).toBeNull();
    expect(vnCollect.title).toBe('Thu 5 triệu đồng của khách');
  });

  it('maps priorities symmetrically between personal to-do and project task scales', () => {
    expect(todoPriorityToProjectPriority(1)).toBe('urgent');
    expect(todoPriorityToProjectPriority(2)).toBe('high');
    expect(todoPriorityToProjectPriority(3)).toBe('medium');
    expect(todoPriorityToProjectPriority(4)).toBe('low');
    expect(todoPriorityToProjectPriority(null)).toBe('none');

    expect(projectPriorityToTodoPriority('urgent')).toBe(1);
    expect(projectPriorityToTodoPriority('high')).toBe(2);
    expect(projectPriorityToTodoPriority('medium')).toBe(3);
    expect(projectPriorityToTodoPriority('low')).toBe(4);
    expect(projectPriorityToTodoPriority('none')).toBe(4);
  });
});
