// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 37B Slice 1 (#11748): Mobile Voice-to-Task and Voice-to-Note Quick Capture.
// Covers pure-TS zero-dep offline VI/EN heuristic parsing, checklist & due-date parsing, validation,
// Web Speech adapter, clipboard paste helper, LudyClient RPC wrappers (context, on-demand metered @Vy
// structure, confirmed project task / org task / online to-do creation), viewer fail-closed guard,
// Hermes regex safety, a11y >=48px targets, and full VI/EN i18n parity.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import {
  VOICE_CHECKLIST_ITEM_MAX,
  VOICE_CHECKLIST_MAX,
  VOICE_NOTE_TITLE_MAX,
  VOICE_TITLE_MAX,
  VOICE_TRANSCRIPT_MAX,
  canUseVoiceCapture,
  computeVoiceDraftSignature,
  createConfirmedOnlineTodoOnServer,
  createConfirmedProjectTaskOnServer,
  createVoicePendingRetryTracker,
  createWebSpeechSession,
  dueYmdTimeToIsoDatetime,
  foldViAscii,
  formatBodyWithChecklist,
  isWebSpeechRecognitionSupported,
  loadVoiceCaptureContextFromServer,
  parseVoiceCaptureTranscript,
  projectPriorityToTodoPriority,
  readClipboardText,
  structureVoiceTranscriptOnServer,
  todoPriorityToProjectPriority,
  validateVoiceCaptureDraft,
  voiceAiStateHintKey,
  voiceSpeechLocaleFor,
  type VoiceCaptureClient,
  type VoiceCaptureStructureApiResult,
  type WebSpeechRecognitionLike,
} from '../src/screens/teamwork/voice-capture-model.ts';

const PROJECT_ACC_ID = '01950000-0000-7000-8000-000000000901';
const PROJECT_WEB_ID = '01950000-0000-7000-8000-000000000902';
const LIST_OPS_ID = '01950000-0000-7000-8000-000000000911';
const TASK_CREATED_ID = '01950000-0000-7000-8000-000000000921';
const TODO_CREATED_ID = '01950000-0000-7000-8000-000000000931';
const IDEMPOTENCY_KEY = '11111111-2222-4333-8444-555555555555';

// Anchor: 2026-12-22 is a Tuesday (UTC day 2)
const TODAY_ISO = '2026-12-22';

const SAMPLE_PROJECTS = [
  { id: PROJECT_ACC_ID, name: 'Kế toán Q4' },
  { id: PROJECT_WEB_ID, name: 'Website Launch' },
] as const;

const SAMPLE_LISTS = [{ id: LIST_OPS_ID, name: 'Việc hiện trường' }] as const;

function makeFakeVoiceClient(overrides?: {
  context?: () => Promise<unknown>;
  structure?: (input: unknown) => Promise<unknown>;
  createTask?: (input: unknown) => Promise<unknown>;
  tasksCreate?: (input: unknown) => Promise<unknown>;
  todoCreate?: (input: unknown) => Promise<unknown>;
}): VoiceCaptureClient {
  return {
    projects: {
      createTask:
        (overrides?.createTask as VoiceCaptureClient['projects']['createTask']) ??
        vi.fn(async () => ({ projectId: PROJECT_ACC_ID, taskId: TASK_CREATED_ID })),
      voiceCapture: {
        context:
          (overrides?.context as VoiceCaptureClient['projects']['voiceCapture']['context']) ??
          vi.fn(async () => ({
            notesEnabled: true,
            canCreateTodo: true,
            canCreateProjectTask: true,
            projects: [...SAMPLE_PROJECTS],
            lists: [...SAMPLE_LISTS],
          })),
        structure:
          (overrides?.structure as VoiceCaptureClient['projects']['voiceCapture']['structure']) ??
          vi.fn(async () => makeStructureResult()),
      },
    },
    tasks: {
      create:
        (overrides?.tasksCreate as VoiceCaptureClient['tasks']['create']) ??
        vi.fn(async () => ({ taskId: TASK_CREATED_ID })),
    },
    notes: {
      todos: {
        create:
          (overrides?.todoCreate as VoiceCaptureClient['notes']['todos']['create']) ??
          vi.fn(async () => ({ todoId: TODO_CREATED_ID, revision: 1 })),
      },
    },
  };
}

function makeStructureResult(
  overrides: Partial<VoiceCaptureStructureApiResult> = {},
): VoiceCaptureStructureApiResult {
  return {
    agent: 'gm',
    operation: 'projects.voice_capture',
    locale: 'vi',
    timeZone: 'Asia/Ho_Chi_Minh',
    draft: {
      target: 'project_task',
      projectId: PROJECT_ACC_ID,
      projectName: 'Kế toán Q4',
      listId: null,
      listName: null,
      title: 'Nộp báo cáo thuế quý 4',
      description: 'Kiểm tra kỹ hóa đơn đầu vào',
      dueOn: '2026-12-23',
      dueTime: '14:30',
      todoPriority: 1,
      projectPriority: 'urgent',
      checklist: ['Kiểm tra hóa đơn', 'Đối chiếu sổ quỹ'],
    },
    notesEnabled: true,
    canCreateTodo: true,
    canCreateProjectTask: true,
    projects: [...SAMPLE_PROJECTS],
    lists: [...SAMPLE_LISTS],
    source: 'ai',
    aiState: 'used',
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

describe('offline VI/EN voice capture heuristic parser (Wave 37B Slice 1, #11748)', () => {
  it('parses Vietnamese transcript with diacritics, priority, due date, time, project hint, and checklist', () => {
    const parsed = parseVoiceCaptureTranscript(
      'Gấp, nộp báo cáo thuế ngày mai lúc 14h30 cho dự án Kế toán Q4, gồm các bước: kiểm tra hóa đơn, đối chiếu sổ quỹ và gửi giám đốc',
      {
        todayIso: TODAY_ISO,
        locale: 'vi',
        projects: SAMPLE_PROJECTS,
        lists: SAMPLE_LISTS,
      },
    );

    expect(parsed.suggestedTarget).toBe('project_task');
    expect(parsed.matchedProjectId).toBe(PROJECT_ACC_ID);
    expect(parsed.todoPriority).toBe(1);
    expect(parsed.projectPriority).toBe('urgent');
    expect(parsed.hasExplicitPriority).toBe(true);
    expect(parsed.dueOn).toBe('2026-12-23');
    expect(parsed.dueTime).toBe('14:30');
    expect(parsed.title).toContain('nộp báo cáo thuế');
    expect(parsed.checklist).toEqual([
      'kiểm tra hóa đơn',
      'đối chiếu sổ quỹ',
      'gửi giám đốc',
    ]);
  });

  it('parses Vietnamese without diacritics, weekdays (thu 2..CN), and personal list hints', () => {
    // 2026-12-22 is Tuesday -> thu 5 is Thursday 2026-12-24
    const parsedThu5 = parseVoiceCaptureTranscript(
      'P2 Goi nha cung cap thu 5 vao danh sach Viec hien truong',
      {
        todayIso: TODAY_ISO,
        locale: 'vi',
        projects: SAMPLE_PROJECTS,
        lists: SAMPLE_LISTS,
      },
    );
    expect(parsedThu5.suggestedTarget).toBe('todo');
    expect(parsedThu5.matchedListId).toBe(LIST_OPS_ID);
    expect(parsedThu5.todoPriority).toBe(2);
    expect(parsedThu5.projectPriority).toBe('high');
    expect(parsedThu5.dueOn).toBe('2026-12-24');
    expect(parsedThu5.title).toBe('Goi nha cung cap');

    // Chu nhat from Tuesday 2026-12-22 -> Sunday 2026-12-27 and strips "tuần này"
    const parsedCn = parseVoiceCaptureTranscript('Kiểm kho chủ nhật tuần này', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(parsedCn.dueOn).toBe('2026-12-27');
    expect(parsedCn.title).toBe('Kiểm kho');

    // "thứ 5 tuần sau" from Tuesday 2026-12-22 -> next week's Thursday 2026-12-31 (NOT Monday!)
    const parsedThu5NextWeek = parseVoiceCaptureTranscript('Họp kiểm toán thứ 5 tuần sau', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(parsedThu5NextWeek.dueOn).toBe('2026-12-31');
    expect(parsedThu5NextWeek.title).toBe('Họp kiểm toán');

    // Vietnamese afternoon/evening time + "mai": "3h chiều mai" -> 15:00 tomorrow
    const parsedAfternoon = parseVoiceCaptureTranscript('Gọi khách 3h chiều mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(parsedAfternoon.dueOn).toBe('2026-12-23');
    expect(parsedAfternoon.dueTime).toBe('15:00');
    expect(parsedAfternoon.title).toBe('Gọi khách');

    // Time without date preserves time text in title instead of dropping it
    const parsedTimeOnly = parseVoiceCaptureTranscript('Họp khách hàng lúc 14h30', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(parsedTimeOnly.dueOn).toBeNull();
    expect(parsedTimeOnly.dueTime).toBeNull();
    expect(parsedTimeOnly.title).toBe('Họp khách hàng lúc 14h30');

    // Hom nay + khẩn
    const parsedToday = parseVoiceCaptureTranscript('Khẩn cấp ký hợp đồng hôm nay', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(parsedToday.dueOn).toBe(TODAY_ISO);
    expect(parsedToday.todoPriority).toBe(1);

    // Explicit DD/MM date with cue and invalid calendar date handling
    const parsedDmy = parseVoiceCaptureTranscript('Chốt công nợ ngày 28/12', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(parsedDmy.dueOn).toBe('2026-12-28');

    const invalidDate = parseVoiceCaptureTranscript('Kiểm tra ngày 31/02', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(invalidDate.dueOn).toBeNull();
  });

  it('does not misparse Vietnamese everyday words via accent folding or English weekday abbreviations', () => {
    const gapKhach = parseVoiceCaptureTranscript('Gặp khách hàng A', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(gapKhach.todoPriority).toBe(4);
    expect(gapKhach.hasExplicitPriority).toBe(false);
    expect(gapKhach.title).toBe('Gặp khách hàng A');

    const doanhThu = parseVoiceCaptureTranscript('Báo cáo doanh thu', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(doanhThu.dueOn).toBeNull();
    expect(doanhThu.title).toBe('Báo cáo doanh thu');

    const datMon = parseVoiceCaptureTranscript('Đặt món ăn trưa', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(datMon.dueOn).toBeNull();
    expect(datMon.title).toBe('Đặt món ăn trưa');

    const theoSat = parseVoiceCaptureTranscript('Theo sát đơn hàng', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(theoSat.dueOn).toBeNull();
    expect(theoSat.title).toBe('Theo sát đơn hàng');

    const chiMai = parseVoiceCaptureTranscript('Gọi chị Mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(chiMai.dueOn).toBeNull();
    expect(chiMai.title).toBe('Gọi chị Mai');

    const khuyenMai = parseVoiceCaptureTranscript('Chạy chương trình khuyến mãi', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(khuyenMai.dueOn).toBeNull();
    expect(khuyenMai.title).toBe('Chạy chương trình khuyến mãi');

    const phaseRange = parseVoiceCaptureTranscript('Giai đoạn 1-2 và hoàn thành 1/2 báo cáo', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(phaseRange.dueOn).toBeNull();
    expect(phaseRange.title).toBe('Giai đoạn 1-2 và hoàn thành 1/2 báo cáo');

    // "Thu 5 triệu tiền hàng" & unaccented "Thu 2 trieu cua khach A" must NOT parse as weekday
    const thu5Trieu = parseVoiceCaptureTranscript('Thu 5 triệu tiền hàng', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(thu5Trieu.dueOn).toBeNull();
    expect(thu5Trieu.title).toBe('Thu 5 triệu tiền hàng');

    const thu2TrieuUnaccented = parseVoiceCaptureTranscript('Thu 2 trieu cua khach A', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(thu2TrieuUnaccented.dueOn).toBeNull();
    expect(thu2TrieuUnaccented.title).toBe('Thu 2 trieu cua khach A');

    // Rejected accent match ("Gặp") must not hide a later valid priority ("gấp")
    const gapThenGap = parseVoiceCaptureTranscript('Gặp khách hàng A gấp', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(gapThenGap.todoPriority).toBe(1);
    expect(gapThenGap.projectPriority).toBe('urgent');
    expect(gapThenGap.title).toBe('Gặp khách hàng A');

    // Checklist cue word boundary: "Review checklists and forms" must NOT split on "checklist"
    const pluralChecklists = parseVoiceCaptureTranscript('Review checklists and forms', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(pluralChecklists.checklist).toEqual([]);
    expect(pluralChecklists.title).toBe('Review checklists and forms');
  });

  it('handles Vietnamese day periods (trưa/đêm/tối vs tôi) and preserves long single-line dictation in description', () => {
    const trua = parseVoiceCaptureTranscript('Họp 1h trưa mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(trua.dueOn).toBe('2026-12-23');
    expect(trua.dueTime).toBe('13:00');
    expect(trua.title).toBe('Họp');

    // Overnight rollover for midnight & small hours (00:00..05:59) attached to "đêm"/"tối":
    // "2h đêm ngày mai" -> night of tomorrow = 2026-12-24 02:00; "12h đêm nay" -> 2026-12-23 00:00
    const dem2h = parseVoiceCaptureTranscript('Chạy batch 2h đêm ngày mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(dem2h.dueOn).toBe('2026-12-24');
    expect(dem2h.dueTime).toBe('02:00');

    const dem12h = parseVoiceCaptureTranscript('Khóa sổ 12h đêm ngày mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(dem12h.dueOn).toBe('2026-12-24');
    expect(dem12h.dueTime).toBe('00:00');

    const dem12hNay = parseVoiceCaptureTranscript('Khóa sổ 12h đêm nay', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(dem12hNay.dueOn).toBe('2026-12-23');
    expect(dem12hNay.dueTime).toBe('00:00');

    const dem1hNay = parseVoiceCaptureTranscript('Chạy đối soát 1h đêm nay', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(dem1hNay.dueOn).toBe('2026-12-23');
    expect(dem1hNay.dueTime).toBe('01:00');

    const pronounToi = parseVoiceCaptureTranscript('Lúc 8h tôi gọi khách ngày mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(pronounToi.dueOn).toBe('2026-12-23');
    expect(pronounToi.dueTime).toBe('08:00');
    expect(pronounToi.title).toBe('tôi gọi khách');

    // Day period spoken BEFORE hour ("Họp chiều mai lúc 3h" -> 15:00, "tối mai 8h" -> 20:00)
    const chieuBeforeHour = parseVoiceCaptureTranscript('Họp chiều mai lúc 3h', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(chieuBeforeHour.dueOn).toBe('2026-12-23');
    expect(chieuBeforeHour.dueTime).toBe('15:00');
    expect(chieuBeforeHour.title).toBe('Họp');

    const toiBeforeHour = parseVoiceCaptureTranscript('Gọi khách tối mai 8h', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(toiBeforeHour.dueOn).toBe('2026-12-23');
    expect(toiBeforeHour.dueTime).toBe('20:00');
    expect(toiBeforeHour.title).toBe('Gọi khách');

    // "9h đem hồ sơ lên thuế ngày mai": "đem" (bring) must NOT fold to "đêm" (21:00)
    const demBringVerb = parseVoiceCaptureTranscript('9h đem hồ sơ lên thuế ngày mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(demBringVerb.dueOn).toBe('2026-12-23');
    expect(demBringVerb.dueTime).toBe('09:00');
    expect(demBringVerb.title).toBe('đem hồ sơ lên thuế');

    // "Sắp xếp thứ tự ưu tiên công việc" and "Ký hợp đồng với bên thứ ba" must NOT parse as weekdays
    const thuTu = parseVoiceCaptureTranscript('Sắp xếp thứ tự ưu tiên công việc', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(thuTu.dueOn).toBeNull();
    expect(thuTu.title).toBe('Sắp xếp thứ tự ưu tiên công việc');

    const benThuBa = parseVoiceCaptureTranscript('Ký hợp đồng với bên thứ ba', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(benThuBa.dueOn).toBeNull();
    expect(benThuBa.title).toBe('Ký hợp đồng với bên thứ ba');

    // Accented "Thứ 5 bộ phận kho kiểm hàng" MUST still parse Thursday (not rejected by "bo")
    const thu5BoPhan = parseVoiceCaptureTranscript('Thứ 5 bộ phận kho kiểm hàng', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(thu5BoPhan.dueOn).toBe('2026-12-24');
    expect(thu5BoPhan.title).toBe('bộ phận kho kiểm hàng');

    // "cuối tuần sau" resolves to next weekend Saturday (2027-01-02 from Tue 2026-12-22) and strips "sau"
    const nextWeekend = parseVoiceCaptureTranscript('Tổng kết cuối tuần sau', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(nextWeekend.dueOn).toBe('2027-01-02');
    expect(nextWeekend.title).toBe('Tổng kết');

    // forcedTarget: 'note' preserves dictated dates, times, and priority intact without stripping
    const forcedNote = parseVoiceCaptureTranscript('Khách A hẹn giao hàng ngày mai lúc 14h', {
      todayIso: TODAY_ISO,
      locale: 'vi',
      forcedTarget: 'note',
    });
    expect(forcedNote.suggestedTarget).toBe('note');
    expect(forcedNote.dueOn).toBeNull();
    expect(forcedNote.dueTime).toBeNull();
    expect(forcedNote.title).toBe('Khách A hẹn giao hàng ngày mai lúc 14h');

    // defaultTarget: 'note' stays note when no explicit project/list cue is present
    const defaultNote = parseVoiceCaptureTranscript('Ý tưởng mở rộng cửa hàng mới', {
      todayIso: TODAY_ISO,
      locale: 'vi',
      defaultTarget: 'note',
    });
    expect(defaultNote.suggestedTarget).toBe('note');

    // Checklist overflow (>20 items) moves extra steps into description instead of dropping them
    const manySteps = Array.from({ length: 23 }, (_, i) => `- Bước kiểm tra số ${i + 1}`).join('\n');
    const overflowed = parseVoiceCaptureTranscript(`Kiểm kho tổng\n${manySteps}`, {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(overflowed.checklist).toHaveLength(VOICE_CHECKLIST_MAX);
    expect(overflowed.description).toContain('Bước kiểm tra số 21');
    expect(overflowed.description).toContain('Bước kiểm tra số 23');

    // Accented allowlist guards for relative dates & priority false positives
    const toiNay = parseVoiceCaptureTranscript('Tổng hợp công nợ từ đầu năm tới nay', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(toiNay.dueOn).toBeNull();
    expect(toiNay.title).toBe('Tổng hợp công nợ từ đầu năm tới nay');

    const ngayMotLan = parseVoiceCaptureTranscript('Kiểm kho ngày một lần', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(ngayMotLan.dueOn).toBeNull();
    expect(ngayMotLan.title).toBe('Kiểm kho ngày một lần');

    const khanHiem = parseVoiceCaptureTranscript('Kiểm tra hàng khan hiếm', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(khanHiem.todoPriority).toBe(4);
    expect(khanHiem.title).toBe('Kiểm tra hàng khan hiếm');

    const fixGapEn = parseVoiceCaptureTranscript('Fix gap in report', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(fixGapEn.todoPriority).toBe(4);
    expect(fixGapEn.title).toBe('Fix gap in report');

    const luongTrungBinh = parseVoiceCaptureTranscript('Tính lương trung bình tháng 12', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(luongTrungBinh.todoPriority).toBe(4);
    expect(luongTrungBinh.title).toBe('Tính lương trung bình tháng 12');

    // "12h tối mai" rolls to 2026-12-24 00:00 (end of tomorrow night, not start of tomorrow)
    const midnightToi = parseVoiceCaptureTranscript('Khóa sổ 12h tối mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(midnightToi.dueOn).toBe('2026-12-24');
    expect(midnightToi.dueTime).toBe('00:00');

    // Half-hour ("rưỡi") and "kém N" times
    const ruoi = parseVoiceCaptureTranscript('Họp 2 giờ rưỡi chiều mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(ruoi.dueOn).toBe('2026-12-23');
    expect(ruoi.dueTime).toBe('14:30');
    expect(ruoi.title).toBe('Họp');

    const kem15 = parseVoiceCaptureTranscript('Họp 3 giờ kém 15 chiều mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(kem15.dueOn).toBe('2026-12-23');
    expect(kem15.dueTime).toBe('14:45');
    expect(kem15.title).toBe('Họp');

    // "thứ 3 tuần này" on Tuesday 2026-12-22 keeps today (delta = 0, not +7 days)
    const thu3ThisWeek = parseVoiceCaptureTranscript('Gửi báo giá thứ 3 tuần này', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(thu3ThisWeek.dueOn).toBe(TODAY_ISO);
    expect(thu3ThisWeek.title).toBe('Gửi báo giá');

    // Negated priority phrases must NOT set urgent/high priority or strip words
    const khongGap = parseVoiceCaptureTranscript('Việc này không gấp', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(khongGap.todoPriority).toBe(4);
    expect(khongGap.title).toBe('Việc này không gấp');

    const notUrgent = parseVoiceCaptureTranscript('Clean up archive not urgent', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(notUrgent.todoPriority).toBe(4);
    expect(notUrgent.title).toBe('Clean up archive not urgent');

    const khongQuanTrong = parseVoiceCaptureTranscript('Mục này không quan trọng', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(khongQuanTrong.todoPriority).toBe(4);
    expect(khongQuanTrong.title).toBe('Mục này không quan trọng');

    // Overnight rollover applies uniformly to explicit dates (ISO, DD/MM/YYYY, cued DD/MM)
    const explicitDmyMidnight = parseVoiceCaptureTranscript('Khóa sổ 12h đêm ngày 25/12', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(explicitDmyMidnight.dueOn).toBe('2026-12-26');
    expect(explicitDmyMidnight.dueTime).toBe('00:00');

    const explicitFullMidnight = parseVoiceCaptureTranscript('Khóa sổ 12h đêm 25/12/2026', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(explicitFullMidnight.dueOn).toBe('2026-12-26');
    expect(explicitFullMidnight.dueTime).toBe('00:00');

    const explicitIsoMidnight = parseVoiceCaptureTranscript('Khóa sổ 12h đêm 2026-12-25', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(explicitIsoMidnight.dueOn).toBe('2026-12-26');
    expect(explicitIsoMidnight.dueTime).toBe('00:00');

    // "kém" time with separately spoken day period ("Chiều mai họp lúc 1h kém 15" -> 12:45)
    const chieuKem15 = parseVoiceCaptureTranscript('Chiều mai họp lúc 1h kém 15', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(chieuKem15.dueOn).toBe('2026-12-23');
    expect(chieuKem15.dueTime).toBe('12:45');
    expect(chieuKem15.title).toBe('họp');

    // "gấp đôi" and "gấp 3 lần" are multipliers, not urgent priority
    const gapDoi = parseVoiceCaptureTranscript('Tăng gấp đôi doanh số', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(gapDoi.todoPriority).toBe(4);
    expect(gapDoi.title).toBe('Tăng gấp đôi doanh số');

    const gap3Lan = parseVoiceCaptureTranscript('Tăng gấp 3 lần lượng đơn', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(gap3Lan.todoPriority).toBe(4);
    expect(gap3Lan.title).toBe('Tăng gấp 3 lần lượng đơn');

    // Project phrase is preserved when target is forced to todo or offline (canCreateProjectTask: false)
    const projectKeptOffline = parseVoiceCaptureTranscript('Nộp báo cáo cho dự án Kế toán Q4', {
      todayIso: TODAY_ISO,
      locale: 'vi',
      projects: SAMPLE_PROJECTS,
      canCreateProjectTask: false,
    });
    expect(projectKeptOffline.suggestedTarget).toBe('todo');
    expect(projectKeptOffline.matchedProjectId).toBeNull();
    expect(projectKeptOffline.title).toBe('Nộp báo cáo cho dự án Kế toán Q4');

    // Extended multiplier guards ("gấp hai lần", "gấp năm lần", "gấp rưỡi", "gấp nhiều lần")
    for (const phrase of [
      'Tăng gấp hai lần doanh số',
      'Doanh thu gấp năm lần quý trước',
      'Tăng gấp rưỡi năng suất',
      'Tiết kiệm gấp nhiều lần thời gian',
    ]) {
      const res = parseVoiceCaptureTranscript(phrase, { todayIso: TODAY_ISO, locale: 'vi' });
      expect(res.todoPriority, phrase).toBe(4);
      expect(res.title, phrase).toBe(phrase);
    }

    // Leading "!" priority delimiter ("!p1", "!gấp")
    const bangP1 = parseVoiceCaptureTranscript('!p1 Fix checkout bug', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(bangP1.todoPriority).toBe(1);
    expect(bangP1.title).toBe('Fix checkout bug');

    const bangGap = parseVoiceCaptureTranscript('!gấp Gửi hóa đơn', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(bangGap.todoPriority).toBe(1);
    expect(bangGap.title).toBe('Gửi hóa đơn');

    // English bare & "by" am/pm times ("Call client tomorrow 5pm", "Send report by 5pm tomorrow")
    const bare5pm = parseVoiceCaptureTranscript('Call client tomorrow 5pm', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(bare5pm.dueOn).toBe('2026-12-23');
    expect(bare5pm.dueTime).toBe('17:00');
    expect(bare5pm.title).toBe('Call client');

    const by5pm = parseVoiceCaptureTranscript('Send report by 5pm tomorrow', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(by5pm.dueOn).toBe('2026-12-23');
    expect(by5pm.dueTime).toBe('17:00');
    expect(by5pm.title).toBe('Send report');

    // "thứ 2 tuần này" on Wednesday 2026-12-23 resolves to Monday 2026-12-21 (NOT next week)
    const pastThisWeek = parseVoiceCaptureTranscript('Đối soát thứ 2 tuần này', {
      todayIso: '2026-12-23',
      locale: 'vi',
    });
    expect(pastThisWeek.dueOn).toBe('2026-12-21');
    expect(pastThisWeek.title).toBe('Đối soát');

    // Day periods before weekdays and explicit dates
    const chieuThu6 = parseVoiceCaptureTranscript('Chiều thứ 6 họp lúc 3h', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(chieuThu6.dueOn).toBe('2026-12-25');
    expect(chieuThu6.dueTime).toBe('15:00');
    expect(chieuThu6.title).toBe('họp');

    const toiThu5 = parseVoiceCaptureTranscript('Tối thứ 5 8h gọi khách', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(toiThu5.dueOn).toBe('2026-12-24');
    expect(toiThu5.dueTime).toBe('20:00');
    expect(toiThu5.title).toBe('gọi khách');

    const chieuNgay25 = parseVoiceCaptureTranscript('Chiều ngày 25/12 họp lúc 3h', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(chieuNgay25.dueOn).toBe('2026-12-25');
    expect(chieuNgay25.dueTime).toBe('15:00');
    expect(chieuNgay25.title).toBe('họp');

    // Weekday suffix "tối" vs "tôi" vs "tới"
    const thu5Toi8h = parseVoiceCaptureTranscript('Họp thứ 5 tối 8h', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(thu5Toi8h.dueOn).toBe('2026-12-24');
    expect(thu5Toi8h.dueTime).toBe('20:00');
    expect(thu5Toi8h.title).toBe('Họp');

    const thu5PronounToi = parseVoiceCaptureTranscript('Thứ 5 tôi gặp khách', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(thu5PronounToi.dueOn).toBe('2026-12-24');
    expect(thu5PronounToi.title).toBe('tôi gặp khách');

    // "kém N phút" consumes trailing "phút"
    const kem15Phut = parseVoiceCaptureTranscript('Họp 3 giờ kém 15 phút chiều mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(kem15Phut.dueOn).toBe('2026-12-23');
    expect(kem15Phut.dueTime).toBe('14:45');
    expect(kem15Phut.title).toBe('Họp');

    // Extended negation phrases ("không cần gấp", "không quá gấp")
    for (const phrase of ['Việc này không cần gấp', 'Việc này không quá gấp']) {
      const res = parseVoiceCaptureTranscript(phrase, { todayIso: TODAY_ISO, locale: 'vi' });
      expect(res.todoPriority, phrase).toBe(4);
      expect(res.title, phrase).toBe(phrase);
    }

    // Dotted English meridiems ("3:00 p.m.", "3 p.m.", "12:30 a.m.")
    const dottedColonPm = parseVoiceCaptureTranscript('Call client at 3:00 p.m. tomorrow', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(dottedColonPm.dueOn).toBe('2026-12-23');
    expect(dottedColonPm.dueTime).toBe('15:00');
    expect(dottedColonPm.title).toBe('Call client');

    const dottedBarePm = parseVoiceCaptureTranscript('Call client 3 p.m. tomorrow', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(dottedBarePm.dueOn).toBe('2026-12-23');
    expect(dottedBarePm.dueTime).toBe('15:00');
    expect(dottedBarePm.title).toBe('Call client');

    const dottedAm = parseVoiceCaptureTranscript('Run backup 12:30 a.m. tomorrow', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(dottedAm.dueOn).toBe('2026-12-23');
    expect(dottedAm.dueTime).toBe('00:30');
    expect(dottedAm.title).toBe('Run backup');

    // Generic checklist words without colon/newline/numbers must NOT split ordinary prose
    const stepsProse = parseVoiceCaptureTranscript('Email next steps to Anna and Bob tomorrow', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(stepsProse.checklist).toEqual([]);
    expect(stepsProse.dueOn).toBe('2026-12-23');
    expect(stepsProse.title).toBe('Email next steps to Anna and Bob');

    const checklistProse = parseVoiceCaptureTranscript('Gửi checklist cho Lan và Hùng ngày mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(checklistProse.checklist).toEqual([]);
    expect(checklistProse.dueOn).toBe('2026-12-23');
    expect(checklistProse.title).toBe('Gửi checklist cho Lan và Hùng');

    const forcedNoteChecklistProse = parseVoiceCaptureTranscript(
      'Gửi checklist: Lan, Hùng ngày mai',
      { todayIso: TODAY_ISO, locale: 'vi', forcedTarget: 'note' },
    );
    expect(forcedNoteChecklistProse.checklist).toEqual([]);
    expect(forcedNoteChecklistProse.title).toBe('Gửi checklist: Lan, Hùng ngày mai');

    // "<hour> <period> nay" (same-day Vietnamese phrases across sáng/trưa/chiều/tối)
    const sangNay = parseVoiceCaptureTranscript('Họp 9h sáng nay', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(sangNay.dueOn).toBe(TODAY_ISO);
    expect(sangNay.dueTime).toBe('09:00');
    expect(sangNay.title).toBe('Họp');

    const truaNay = parseVoiceCaptureTranscript('Gặp đối tác 1h trưa nay', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(truaNay.dueOn).toBe(TODAY_ISO);
    expect(truaNay.dueTime).toBe('13:00');

    const chieuNay = parseVoiceCaptureTranscript('Gửi báo giá 3h chiều nay', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(chieuNay.dueOn).toBe(TODAY_ISO);
    expect(chieuNay.dueTime).toBe('15:00');
    expect(chieuNay.title).toBe('Gửi báo giá');

    const toiNay8h = parseVoiceCaptureTranscript('Gọi khách 8h tối nay', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(toiNay8h.dueOn).toBe(TODAY_ISO);
    expect(toiNay8h.dueTime).toBe('20:00');

    // Spoken "giờ" with optional minutes/phút + duration guard ("trong 3 giờ")
    const spokenGio = parseVoiceCaptureTranscript('Gọi khách 3 giờ chiều mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(spokenGio.dueOn).toBe('2026-12-23');
    expect(spokenGio.dueTime).toBe('15:00');
    expect(spokenGio.title).toBe('Gọi khách');

    const spokenGioPhut = parseVoiceCaptureTranscript('Họp tổng kết 14 giờ 30 phút ngày mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(spokenGioPhut.dueOn).toBe('2026-12-23');
    expect(spokenGioPhut.dueTime).toBe('14:30');
    expect(spokenGioPhut.title).toBe('Họp tổng kết');

    const durationGio = parseVoiceCaptureTranscript('Hoàn thành kiểm thử trong 3 giờ ngày mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(durationGio.dueOn).toBe('2026-12-23');
    expect(durationGio.dueTime).toBeNull();
    expect(durationGio.title).toContain('trong 3 giờ');

    // Text between checklist cue and step 1 is preserved in header for both to-dos and notes
    const cuePrefixTodo = parseVoiceCaptureTranscript(
      'Chuẩn bị các bước cho hội nghị khách hàng: 1. đặt phòng 2. gửi thư',
      { todayIso: TODAY_ISO, locale: 'vi' },
    );
    expect(cuePrefixTodo.title).toBe('Chuẩn bị cho hội nghị khách hàng');
    expect(cuePrefixTodo.checklist).toEqual(['đặt phòng', 'gửi thư']);

    // Private notes preserve dictated text, checked items ([x]), duplicates, and mixed line order verbatim
    const cuePrefixNote = parseVoiceCaptureTranscript(
      'Ghi chú: Chuẩn bị các bước cho hội nghị khách hàng: 1. đặt phòng 2. gửi thư',
      { todayIso: TODAY_ISO, locale: 'vi' },
    );
    expect(cuePrefixNote.suggestedTarget).toBe('note');
    expect(cuePrefixNote.title).toBe(
      'Chuẩn bị các bước cho hội nghị khách hàng: 1. đặt phòng 2. gửi thư',
    );
    expect(cuePrefixNote.checklist).toEqual([]);

    const multilineVerbatimNote = parseVoiceCaptureTranscript(
      'Ghi chú: Kiểm kho quý 4\n[x] Đã mở kho\nGhi chú thêm ở giữa\n- Đếm hàng\n- Đếm hàng',
      { todayIso: TODAY_ISO, locale: 'vi' },
    );
    expect(multilineVerbatimNote.suggestedTarget).toBe('note');
    expect(multilineVerbatimNote.title).toBe('Kiểm kho quý 4');
    expect(multilineVerbatimNote.checklist).toEqual([]);
    expect(multilineVerbatimNote.description).toBe(
      '[x] Đã mở kho\nGhi chú thêm ở giữa\n- Đếm hàng\n- Đếm hàng',
    );

    // Note cue detected BEFORE inline checklist splitting: prose with colon after "checklist" stays intact
    const noteInlineChecklistProse = parseVoiceCaptureTranscript(
      'Ghi chú: Gửi checklist: Lan, Hùng ngày mai',
      { todayIso: TODAY_ISO, locale: 'vi' },
    );
    expect(noteInlineChecklistProse.suggestedTarget).toBe('note');
    expect(noteInlineChecklistProse.title).toBe('Gửi checklist: Lan, Hùng ngày mai');
    expect(noteInlineChecklistProse.checklist).toEqual([]);
    expect(noteInlineChecklistProse.dueOn).toBeNull();

    // Multiline text before inline checklist cue preserves line 1 as title and middle lines in description
    const multilineBeforeCue = parseVoiceCaptureTranscript(
      'Kiểm kho\nMang theo sổ quỹ\nChecklist:\n- đếm hàng\n- chốt sổ',
      { todayIso: TODAY_ISO, locale: 'vi' },
    );
    expect(multilineBeforeCue.title).toBe('Kiểm kho');
    expect(multilineBeforeCue.description).toBe('Mang theo sổ quỹ');
    expect(multilineBeforeCue.checklist).toEqual(['đếm hàng', 'chốt sổ']);

    // Short T2..T7 and CN require date/time context; ordinal phrases before "thứ <day>" are rejected
    const doanhThuT5 = parseVoiceCaptureTranscript('Báo cáo doanh thu T5', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(doanhThuT5.dueOn).toBeNull();
    expect(doanhThuT5.title).toBe('Báo cáo doanh thu T5');

    const cnHaNoi = parseVoiceCaptureTranscript('Họp với CN Hà Nội', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(cnHaNoi.dueOn).toBeNull();
    expect(cnHaNoi.title).toBe('Họp với CN Hà Nội');

    const lanThuHai = parseVoiceCaptureTranscript('Họp đối tác lần thứ hai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(lanThuHai.dueOn).toBeNull();
    expect(lanThuHai.title).toBe('Họp đối tác lần thứ hai');

    const t5WithContext = parseVoiceCaptureTranscript('Họp T5 tuần sau', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(t5WithContext.dueOn).toBe('2026-12-31');
    expect(t5WithContext.title).toBe('Họp');

    const cnWithTime = parseVoiceCaptureTranscript('Họp CN lúc 9h', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(cnWithTime.dueOn).toBe('2026-12-27');
    expect(cnWithTime.dueTime).toBe('09:00');
    expect(cnWithTime.title).toBe('Họp');

    // "đêm nay", "đêm mai", and "tonight" with evening/overnight time rollover
    const demNay11h = parseVoiceCaptureTranscript('Chạy batch đêm nay lúc 11h', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(demNay11h.dueOn).toBe(TODAY_ISO);
    expect(demNay11h.dueTime).toBe('23:00');
    expect(demNay11h.title).toBe('Chạy batch');

    const tonight11pm = parseVoiceCaptureTranscript('Run batch tonight at 11pm', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(tonight11pm.dueOn).toBe(TODAY_ISO);
    expect(tonight11pm.dueTime).toBe('23:00');
    expect(tonight11pm.title).toBe('Run batch');

    // English "tonight" uses evening PM period ("toi"), never overnight rollover for 1..5
    const tonight530 = parseVoiceCaptureTranscript('Call client at 5:30 tonight', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(tonight530.dueOn).toBe(TODAY_ISO);
    expect(tonight530.dueTime).toBe('17:30');
    expect(tonight530.title).toBe('Call client');

    const tonight1130 = parseVoiceCaptureTranscript('Run batch at 11:30 tonight', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(tonight1130.dueOn).toBe(TODAY_ISO);
    expect(tonight1130.dueTime).toBe('23:30');
    expect(tonight1130.title).toBe('Run batch');

    // English bare "sat" and "sun" require date/time context so everyday words stay intact
    const satVerb = parseVoiceCaptureTranscript('We sat with ACME to review pricing', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(satVerb.dueOn).toBeNull();
    expect(satVerb.title).toBe('We sat with ACME to review pricing');

    const satVerbWithFri = parseVoiceCaptureTranscript(
      'We sat with ACME to review pricing on Fri',
      { todayIso: TODAY_ISO, locale: 'en' },
    );
    expect(satVerbWithFri.dueOn).toBe('2026-12-25');
    expect(satVerbWithFri.title).toBe('We sat with ACME to review pricing');

    const sunNoun = parseVoiceCaptureTranscript('Avoid sun exposure on samples', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(sunNoun.dueOn).toBeNull();
    expect(sunNoun.title).toBe('Avoid sun exposure on samples');

    const bySat = parseVoiceCaptureTranscript('Deliver order by Sat', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(bySat.dueOn).toBe('2026-12-26');
    expect(bySat.title).toBe('Deliver order');

    // Vietnamese words folding to "am" (e.g. "ấm") must NOT match English am/pm time
    const mua2AmTra = parseVoiceCaptureTranscript('Mua 2 ấm trà ngày mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(mua2AmTra.dueOn).toBe('2026-12-23');
    expect(mua2AmTra.dueTime).toBeNull();
    expect(mua2AmTra.title).toBe('Mua 2 ấm trà');

    // Multiline prose containing generic checklist cues without ":", newline after cue, or bullets must NOT split
    const multilineViCueProse = parseVoiceCaptureTranscript(
      'Xem lại các bước triển khai\nGọi chị Lan',
      { todayIso: TODAY_ISO, locale: 'vi' },
    );
    expect(multilineViCueProse.title).toBe('Xem lại các bước triển khai');
    expect(multilineViCueProse.description).toBe('Gọi chị Lan');
    expect(multilineViCueProse.checklist).toEqual([]);

    const multilineEnCueProse = parseVoiceCaptureTranscript(
      'Email next steps to Anna\nCall Bob',
      { todayIso: TODAY_ISO, locale: 'en' },
    );
    expect(multilineEnCueProse.title).toBe('Email next steps to Anna');
    expect(multilineEnCueProse.description).toBe('Call Bob');
    expect(multilineEnCueProse.checklist).toEqual([]);

    // Strict accent guards on "tuần sau"/"tuần tới" and "chủ nhật" reject person name "Tuấn" and "hình chữ nhật"
    const goiChoTuan = parseVoiceCaptureTranscript('Gọi cho Tuấn sau cuộc họp', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(goiChoTuan.dueOn).toBeNull();
    expect(goiChoTuan.title).toBe('Gọi cho Tuấn sau cuộc họp');

    const tuanToiLayHang = parseVoiceCaptureTranscript('Tuấn tới lấy hàng', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(tuanToiLayHang.dueOn).toBeNull();
    expect(tuanToiLayHang.title).toBe('Tuấn tới lấy hàng');

    const thu6TuanToi = parseVoiceCaptureTranscript('Thứ 6 Tuấn tới giao hàng', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(thu6TuanToi.dueOn).toBe('2026-12-25');
    expect(thu6TuanToi.title).toBe('Tuấn tới giao hàng');

    const hinhChuNhat = parseVoiceCaptureTranscript('In bảng hiệu hình chữ nhật', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(hinhChuNhat.dueOn).toBeNull();
    expect(hinhChuNhat.title).toBe('In bảng hiệu hình chữ nhật');

    // Spoken Vietnamese date "ngày D tháng M [năm YYYY]" (with optional leading weekday)
    const spokenDateWithWeekday = parseVoiceCaptureTranscript('Họp thứ 2 ngày 4 tháng 1', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(spokenDateWithWeekday.dueOn).toBe('2027-01-04');
    expect(spokenDateWithWeekday.title).toBe('Họp');

    const spokenDateNoYear = parseVoiceCaptureTranscript('Nộp thuế ngày 25 tháng 12', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(spokenDateNoYear.dueOn).toBe('2026-12-25');
    expect(spokenDateNoYear.title).toBe('Nộp thuế');

    const spokenDateAccentGuard = parseVoiceCaptureTranscript('Đội 1 thắng 3 trận', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(spokenDateAccentGuard.dueOn).toBeNull();
    expect(spokenDateAccentGuard.title).toBe('Đội 1 thắng 3 trận');

    // "quan trọng" and "important" set P2 priority without stripping ordinary adjectives from titles
    const khachQuanTrong = parseVoiceCaptureTranscript('Gặp khách hàng quan trọng', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(khachQuanTrong.todoPriority).toBe(2);
    expect(khachQuanTrong.projectPriority).toBe('high');
    expect(khachQuanTrong.title).toBe('Gặp khách hàng quan trọng');

    const importantContract = parseVoiceCaptureTranscript('Review important contract', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(importantContract.todoPriority).toBe(2);
    expect(importantContract.projectPriority).toBe('high');
    expect(importantContract.title).toBe('Review important contract');

    const standaloneQuanTrong = parseVoiceCaptureTranscript('Quan trọng: gửi hợp đồng', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(standaloneQuanTrong.todoPriority).toBe(2);
    expect(standaloneQuanTrong.title).toBe('gửi hợp đồng');

    // Spoken VN duration/cost "N tháng M lần/triệu" must NOT parse as calendar dates
    const acEvery6Months = parseVoiceCaptureTranscript('Kiểm tra máy lạnh 6 tháng 1 lần', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(acEvery6Months.dueOn).toBeNull();
    expect(acEvery6Months.title).toBe('Kiểm tra máy lạnh 6 tháng 1 lần');

    const warehouseRent = parseVoiceCaptureTranscript('Thuê kho 12 tháng 5 triệu', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(warehouseRent.dueOn).toBeNull();
    expect(warehouseRent.title).toBe('Thuê kho 12 tháng 5 triệu');

    const maintenanceTomorrow = parseVoiceCaptureTranscript(
      'Bảo trì 3 tháng 1 lần, bắt đầu ngày mai',
      { todayIso: TODAY_ISO, locale: 'vi' },
    );
    expect(maintenanceTomorrow.dueOn).toBe('2026-12-23');
    expect(maintenanceTomorrow.title).toContain('3 tháng 1 lần');

    // Midnight 0h / 00:30 / 12:30am combined with "đêm nay" / "tonight" rolls over to next day
    const demNay0h = parseVoiceCaptureTranscript('Chạy batch đêm nay lúc 0h', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(demNay0h.dueOn).toBe('2026-12-23');
    expect(demNay0h.dueTime).toBe('00:00');
    expect(demNay0h.title).toBe('Chạy batch');

    const tonight1230am = parseVoiceCaptureTranscript('Run batch 12:30am tonight', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(tonight1230am.dueOn).toBe('2026-12-23');
    expect(tonight1230am.dueTime).toBe('00:30');
    expect(tonight1230am.title).toBe('Run batch');

    // Approximate clock prefixes ("khoảng 3h chiều mai", "about 3pm tomorrow") still parse clock times
    const khoang3hChieu = parseVoiceCaptureTranscript('Gặp khách khoảng 3h chiều mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(khoang3hChieu.dueOn).toBe('2026-12-23');
    expect(khoang3hChieu.dueTime).toBe('15:00');
    expect(khoang3hChieu.title).toBe('Gặp khách');

    const about3pm = parseVoiceCaptureTranscript('Call Bob about 3pm tomorrow', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(about3pm.dueOn).toBe('2026-12-23');
    expect(about3pm.dueTime).toBe('15:00');
    expect(about3pm.title).toBe('Call Bob');

    // Plain "này" suffix after Vietnamese weekday ("Họp thứ 6 này") is consumed cleanly
    const thu6Nay = parseVoiceCaptureTranscript('Họp thứ 6 này', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(thu6Nay.dueOn).toBe('2026-12-25');
    expect(thu6Nay.title).toBe('Họp');

    // Vietnamese time prepositions ("trước", "vào") before clock time + day period are consumed cleanly
    const truoc5hChieuMai = parseVoiceCaptureTranscript('Nộp báo cáo trước 5h chiều mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(truoc5hChieuMai.dueOn).toBe('2026-12-23');
    expect(truoc5hChieuMai.dueTime).toBe('17:00');
    expect(truoc5hChieuMai.title).toBe('Nộp báo cáo');

    const vao3hChieuMai = parseVoiceCaptureTranscript('Họp vào 3h chiều mai', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(vao3hChieuMai.dueOn).toBe('2026-12-23');
    expect(vao3hChieuMai.dueTime).toBe('15:00');
    expect(vao3hChieuMai.title).toBe('Họp');

    // Proper-noun event names ("Black Friday", "Cyber Monday") must NOT parse as weekdays
    const blackFridayVi = parseVoiceCaptureTranscript('Chạy quảng cáo Black Friday', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(blackFridayVi.dueOn).toBeNull();
    expect(blackFridayVi.title).toBe('Chạy quảng cáo Black Friday');

    const cyberMondayEn = parseVoiceCaptureTranscript('Prepare Cyber Monday promo', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(cyberMondayEn.dueOn).toBeNull();
    expect(cyberMondayEn.title).toBe('Prepare Cyber Monday promo');

    const demMai1h = parseVoiceCaptureTranscript('Chạy batch đêm mai lúc 1h', {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(demMai1h.dueOn).toBe('2026-12-24');
    expect(demMai1h.dueTime).toBe('01:00');
    expect(demMai1h.title).toBe('Chạy batch');

    // English weekday "this" prefix and "next week" / "this week" suffix
    const fridayNextWeek = parseVoiceCaptureTranscript('Send report Friday next week', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(fridayNextWeek.dueOn).toBe('2027-01-01');
    expect(fridayNextWeek.title).toBe('Send report');

    const thisFriday = parseVoiceCaptureTranscript('Send report this Friday', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(thisFriday.dueOn).toBe('2026-12-25');
    expect(thisFriday.title).toBe('Send report');

    // Long single-line note (>200 chars) preserves full dictation text in description without silent loss
    const longNoteBody = Array.from({ length: 40 }, (_, i) => `Chi tiết mục ${i + 1} cho kế hoạch quý tới`).join(' ');
    const longNote = parseVoiceCaptureTranscript(`Ghi chú: ${longNoteBody}`, {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(longNote.suggestedTarget).toBe('note');
    expect(longNote.title.length).toBeLessThanOrEqual(VOICE_NOTE_TITLE_MAX);
    expect(longNote.title.length).toBeGreaterThan(100);
    expect(longNote.description).toBe(longNoteBody);

    // Long single-line to-do (>300 chars) preserves full text in description
    const longTodoText = Array.from({ length: 45 }, (_, i) => `Kiểm tra hạng mục số ${i + 1}`).join(' ');
    const longTodo = parseVoiceCaptureTranscript(longTodoText, {
      todayIso: TODAY_ISO,
      locale: 'vi',
    });
    expect(longTodo.suggestedTarget).toBe('todo');
    expect(longTodo.title.length).toBeLessThanOrEqual(VOICE_TITLE_MAX);
    expect(longTodo.description).toBe(longTodoText);
  });

  it('parses English transcripts with priority, relative dates, project cues, and multiline/numbered checklists', () => {
    const parsed = parseVoiceCaptureTranscript(
      'Urgent finalize landing page tomorrow for project Website Launch\n- Update pricing hero\n- Verify mobile menu\n- Update pricing hero',
      {
        todayIso: TODAY_ISO,
        locale: 'en',
        projects: SAMPLE_PROJECTS,
      },
    );

    expect(parsed.suggestedTarget).toBe('project_task');
    expect(parsed.matchedProjectId).toBe(PROJECT_WEB_ID);
    expect(parsed.dueOn).toBe('2026-12-23');
    expect(parsed.todoPriority).toBe(1);
    expect(parsed.projectPriority).toBe('urgent');
    // Deduplicates case-insensitively
    expect(parsed.checklist).toEqual(['Update pricing hero', 'Verify mobile menu']);

    const numbered = parseVoiceCaptureTranscript(
      'Prepare client handover next monday: 1. Export invoices 2. Share portal link',
      { todayIso: TODAY_ISO, locale: 'en' },
    );
    expect(numbered.dueOn).toBe('2026-12-28');
    expect(numbered.checklist).toEqual(['Export invoices', 'Share portal link']);

    const dayAfter = parseVoiceCaptureTranscript('Send invoice day after tomorrow', {
      todayIso: TODAY_ISO,
      locale: 'en',
    });
    expect(dayAfter.dueOn).toBe('2026-12-24');
    expect(dayAfter.title).toBe('Send invoice');
  });

  it('detects private note intent and preserves multi-line body without forcing due dates', () => {
    const parsed = parseVoiceCaptureTranscript(
      'Ghi chú: Ý tưởng gói dịch vụ Q1\nTập trung SME tại TP.HCM\nNgân sách 1,500 USD',
      { todayIso: TODAY_ISO, locale: 'vi' },
    );
    expect(parsed.suggestedTarget).toBe('note');
    expect(parsed.title).toBe('Ý tưởng gói dịch vụ Q1');
    expect(parsed.description).toContain('Tập trung SME tại TP.HCM');
    expect(parsed.description).toContain('1,500 USD');
    expect(parsed.dueOn).toBeNull();
  });

  it('preserves decimal commas inside checklist items and sanitizes control chars and em dashes', () => {
    const parsed = parseVoiceCaptureTranscript(
      'Kiểm toán\u0007 \u2014 checklist: đối chiếu 1,500 hóa đơn, chốt sổ quỹ',
      { todayIso: TODAY_ISO, locale: 'vi' },
    );
    expect(parsed.title).not.toContain('\u0007');
    expect(parsed.title).not.toContain('\u2014');
    expect(parsed.checklist).toEqual(['đối chiếu 1,500 hóa đơn', 'chốt sổ quỹ']);
    expect(foldViAscii('Đặng Thị Ánh')).toBe('dang thi anh');
  });
});

describe('validation, checklist body formatting, and timezone due conversion', () => {
  it('validates editable voice drafts strictly across all targets and bounds', () => {
    expect(
      validateVoiceCaptureDraft({
        target: 'todo',
        title: '   ',
        description: '',
        dueOn: null,
        dueTime: null,
        todoPriority: 4,
        projectPriority: 'none',
        projectId: null,
        listId: null,
        checklist: [],
      }),
    ).toEqual({ ok: false, reason: 'empty_title' });

    expect(
      validateVoiceCaptureDraft({
        target: 'note',
        title: 'a'.repeat(VOICE_NOTE_TITLE_MAX + 1),
        description: '',
        dueOn: null,
        dueTime: null,
        todoPriority: 4,
        projectPriority: 'none',
        projectId: null,
        listId: null,
        checklist: [],
      }),
    ).toEqual({ ok: false, reason: 'title_too_long', max: VOICE_NOTE_TITLE_MAX });

    expect(
      validateVoiceCaptureDraft(
        {
          target: 'project_task',
          title: 'Deploy mobile app',
          description: '',
          dueOn: '2026-12-30',
          dueTime: null,
          todoPriority: 2,
          projectPriority: 'high',
          projectId: null,
          listId: null,
          checklist: [],
        },
        { requireProjectSelection: true },
      ),
    ).toEqual({ ok: false, reason: 'project_required' });

    expect(
      validateVoiceCaptureDraft({
        target: 'todo',
        title: 'Check tax filing',
        description: '',
        dueOn: '2026-02-31',
        dueTime: null,
        todoPriority: 1,
        projectPriority: 'urgent',
        projectId: null,
        listId: null,
        checklist: [],
      }),
    ).toEqual({ ok: false, reason: 'invalid_due_date' });

    expect(
      validateVoiceCaptureDraft({
        target: 'todo',
        title: 'Check tax filing',
        description: '',
        dueOn: '2026-12-23',
        dueTime: '25:99',
        todoPriority: 1,
        projectPriority: 'urgent',
        projectId: null,
        listId: null,
        checklist: [],
      }),
    ).toEqual({ ok: false, reason: 'invalid_due_time' });

    expect(
      validateVoiceCaptureDraft({
        target: 'todo',
        title: 'Too many steps',
        description: '',
        dueOn: null,
        dueTime: null,
        todoPriority: 4,
        projectPriority: 'none',
        projectId: null,
        listId: null,
        checklist: Array.from({ length: VOICE_CHECKLIST_MAX + 1 }, (_, i) => `Step ${i}`),
      }),
    ).toEqual({ ok: false, reason: 'checklist_max_steps', max: VOICE_CHECKLIST_MAX });

    expect(
      validateVoiceCaptureDraft({
        target: 'todo',
        title: 'Long step',
        description: '',
        dueOn: null,
        dueTime: null,
        todoPriority: 4,
        projectPriority: 'none',
        projectId: null,
        listId: null,
        checklist: ['x'.repeat(VOICE_CHECKLIST_ITEM_MAX + 1)],
      }),
    ).toEqual({ ok: false, reason: 'checklist_too_long', max: VOICE_CHECKLIST_ITEM_MAX });

    expect(formatBodyWithChecklist('Ghi chú thêm', ['Bước A', 'Bước B'])).toBe(
      'Ghi chú thêm\n\n- [ ] Bước A\n- [ ] Bước B',
    );
    expect(
      formatBodyWithChecklist('Gọi xác nhận', ['Bước A'], { offlineDueTime: '14:30' }),
    ).toBe('Gọi xác nhận\n\n[14:30]\n\n- [ ] Bước A');
    expect(
      validateVoiceCaptureDraft(
        {
          target: 'note',
          title: 'Combined overflow check',
          description: 'a'.repeat(3900),
          dueOn: null,
          dueTime: null,
          todoPriority: 4,
          projectPriority: 'none',
          projectId: null,
          listId: null,
          checklist: ['b'.repeat(150)],
        },
        { checkCombinedBody: true },
      ),
    ).toEqual({ ok: false, reason: 'body_too_long', max: 4000 });
    expect(dueYmdTimeToIsoDatetime('2026-12-23', '14:30', 'Asia/Ho_Chi_Minh')).toBe(
      '2026-12-23T07:30:00.000Z',
    );
    expect(dueYmdTimeToIsoDatetime('2026-12-23', null, 'Asia/Ho_Chi_Minh')).toBe(
      '2026-12-23T10:00:00.000Z',
    );
    expect(todoPriorityToProjectPriority(1)).toBe('urgent');
    expect(todoPriorityToProjectPriority(4, false)).toBe('none');
    expect(projectPriorityToTodoPriority('high')).toBe(2);
    expect(projectPriorityToTodoPriority('none')).toBe(4);
  });
});

describe('feature-detected Web Speech adapter and clipboard paste helper', () => {
  it('handles unsupported runtimes cleanly and streams transcripts on WebView/Expo Web', () => {
    expect(isWebSpeechRecognitionSupported({})).toBe(false);
    expect(voiceSpeechLocaleFor('vi')).toBe('vi-VN');
    expect(voiceSpeechLocaleFor('en')).toBe('en-US');

    const latest: { current: WebSpeechRecognitionLike | null } = { current: null };
    const getInstance = () => latest.current;
    class FakeSpeechRecognition implements WebSpeechRecognitionLike {
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onstart: (() => void) | null = null;
      onresult: WebSpeechRecognitionLike['onresult'] = null;
      onerror: WebSpeechRecognitionLike['onerror'] = null;
      onend: (() => void) | null = null;
      started = false;
      stopped = false;
      aborted = false;
      constructor() {
        latest.current = this;
      }
      start() {
        this.started = true;
        this.onstart?.();
      }
      stop() {
        this.stopped = true;
        this.onend?.();
      }
      abort() {
        this.aborted = true;
      }
    }

    const fakeWin = { webkitSpeechRecognition: FakeSpeechRecognition };
    expect(isWebSpeechRecognitionSupported(fakeWin)).toBe(true);

    const states: string[] = [];
    const updates: string[] = [];
    const session = createWebSpeechSession({
      lang: 'vi-VN',
      windowRef: fakeWin,
      onStateChange: (s) => states.push(s),
      onTranscript: (u) => updates.push(u.combinedTranscript),
    });

    expect(session.start('Gấp')).toBe(true);
    expect(states).toEqual(['listening']);
    getInstance()?.onresult?.({
      results: {
        length: 2,
        0: { isFinal: true, length: 1, 0: { transcript: 'nộp báo cáo' } },
        1: { isFinal: false, length: 1, 0: { transcript: 'ngày mai' } },
      },
    });
    expect(updates).toEqual(['Gấp nộp báo cáo ngày mai']);

    getInstance()?.onerror?.({ error: 'not-allowed' });
    expect(states).toContain('permission_denied');

    session.dispose();
    // Post-dispose callbacks must be ignored
    const countBefore = updates.length;
    getInstance()?.onresult?.({
      results: { length: 1, 0: { isFinal: true, length: 1, 0: { transcript: 'stale' } } },
    });
    expect(updates.length).toBe(countBefore);
  });

  it('reads clipboard text from native RN Clipboard or web clipboard fallback safely', async () => {
    expect(
      await readClipboardText({ getClipboardString: async () => '  Gọi khách hàng  ' }),
    ).toBe('  Gọi khách hàng  ');
    expect(
      await readClipboardText({
        getClipboardString: async () => {
          throw new Error('denied');
        },
      }),
    ).toBeNull();
  });
});

describe('LudyClient voice capture RPC wrappers, AI degradation, and role fail-closed guards', () => {
  it('enforces viewer fail-closed role guard and loads context with zero AI spend', async () => {
    expect(canUseVoiceCapture('owner')).toBe(true);
    expect(canUseVoiceCapture('admin')).toBe(true);
    expect(canUseVoiceCapture('member')).toBe(true);
    expect(canUseVoiceCapture('viewer')).toBe(false);
    expect(canUseVoiceCapture(null)).toBe(false);

    const structureMock = vi.fn(async () => makeStructureResult());
    const client = makeFakeVoiceClient({ structure: structureMock });

    const ctx = await loadVoiceCaptureContextFromServer({ client });
    expect(ctx.ok).toBe(true);
    if (ctx.ok) {
      expect(ctx.value.projects).toHaveLength(2);
      expect(ctx.value.lists).toHaveLength(1);
    }
    expect(structureMock).not.toHaveBeenCalled();
  });

  it('calls projects.voiceCapture.structure only on demand and omits preferredTarget for note', async () => {
    const structureMock = vi.fn(async () => makeStructureResult({ source: 'deterministic', aiState: 'budget' }));
    const client = makeFakeVoiceClient({ structure: structureMock });

    const res = await structureVoiceTranscriptOnServer({
      client,
      transcript: 'Ghi chú: kế hoạch mở chi nhánh',
      locale: 'vi',
      timeZone: 'Asia/Ho_Chi_Minh',
      preferredTarget: 'note',
      preferredProjectId: null,
      preferredListId: null,
    });
    expect(res.ok).toBe(true);
    expect(structureMock).toHaveBeenCalledWith({
      transcript: 'Ghi chú: kế hoạch mở chi nhánh',
      locale: 'vi',
      timeZone: 'Asia/Ho_Chi_Minh',
      preferredProjectId: null,
      preferredListId: null,
    });

    expect(voiceAiStateHintKey('used')).toBe('teamwork.voice.taintedNotice');
    expect(voiceAiStateHintKey('off')).toBe('teamwork.voice.aiStateOff');
    expect(voiceAiStateHintKey('paused')).toBe('teamwork.voice.aiStatePaused');
    expect(voiceAiStateHintKey('forbidden')).toBe('teamwork.voice.aiStateForbidden');
    expect(voiceAiStateHintKey('budget')).toBe('teamwork.voice.aiStateBudget');
    expect(voiceAiStateHintKey('busy')).toBe('teamwork.voice.aiStateBusy');
    expect(voiceAiStateHintKey('refused')).toBe('teamwork.voice.aiStateRefused');
    expect(voiceAiStateHintKey('unavailable')).toBe('teamwork.voice.aiStateUnavailable');
  });

  it('creates confirmed project tasks via projects.createTask (or tasks.create fallback) and online to-dos', async () => {
    const createProjectTaskMock = vi.fn(async () => ({
      projectId: PROJECT_ACC_ID,
      taskId: TASK_CREATED_ID,
    }));
    const createOrgTaskMock = vi.fn(async () => ({ taskId: TASK_CREATED_ID }));
    const createTodoMock = vi.fn(async () => ({ todoId: TODO_CREATED_ID, revision: 1 }));
    const client = makeFakeVoiceClient({
      createTask: createProjectTaskMock,
      tasksCreate: createOrgTaskMock,
      todoCreate: createTodoMock,
    });

    const withProject = await createConfirmedProjectTaskOnServer({
      client,
      projectId: PROJECT_ACC_ID,
      title: 'Nộp báo cáo thuế',
      description: 'Kiểm tra sổ sách',
      dueOn: '2026-12-23',
      dueTime: '14:30',
      timeZone: 'Asia/Ho_Chi_Minh',
      projectPriority: 'urgent',
      checklist: ['Bước 1', 'Bước 2'],
      idempotencyKey: IDEMPOTENCY_KEY,
    });
    expect(withProject.ok).toBe(true);
    expect(createProjectTaskMock).toHaveBeenCalledWith({
      projectId: PROJECT_ACC_ID,
      title: 'Nộp báo cáo thuế',
      description: 'Kiểm tra sổ sách',
      assigneePositionId: null,
      due: '2026-12-23T07:30:00.000Z',
      priority: 'urgent',
      checklist: [
        { text: 'Bước 1', done: false },
        { text: 'Bước 2', done: false },
      ],
      idempotencyKey: IDEMPOTENCY_KEY,
    });

    const withoutProject = await createConfirmedProjectTaskOnServer({
      client,
      projectId: null,
      title: 'General team task',
      description: '',
      dueOn: null,
      dueTime: null,
      timeZone: 'Asia/Ho_Chi_Minh',
      projectPriority: 'none',
      checklist: [],
      idempotencyKey: IDEMPOTENCY_KEY,
    });
    expect(withoutProject.ok).toBe(true);
    expect(createOrgTaskMock).toHaveBeenCalledWith({
      title: 'General team task',
      assigneePositionId: null,
      idempotencyKey: IDEMPOTENCY_KEY,
    });

    const onlineTodo = await createConfirmedOnlineTodoOnServer({
      client,
      title: 'Gọi nhà cung cấp',
      description: 'Xác nhận lịch giao',
      dueOn: '2026-12-24',
      dueTime: '09:00',
      timeZone: 'Asia/Ho_Chi_Minh',
      todoPriority: 2,
      listId: LIST_OPS_ID,
      checklist: ['Hỏi giá', 'Chốt ngày giao'],
      idempotencyKey: IDEMPOTENCY_KEY,
    });
    expect(onlineTodo.ok).toBe(true);
    expect(createTodoMock).toHaveBeenCalledWith({
      title: 'Gọi nhà cung cấp',
      details: 'Xác nhận lịch giao',
      checklist: [
        { text: 'Hỏi giá', done: false },
        { text: 'Chốt ngày giao', done: false },
      ],
      priority: 2,
      listId: LIST_OPS_ID,
      dueOn: '2026-12-24',
      dueTime: '09:00',
      timeZone: 'Asia/Ho_Chi_Minh',
      reminder: 'auto',
      idempotencyKey: IDEMPOTENCY_KEY,
    });
  });
});

describe('Hermes safety, SPDX, zero auto-spend, >=48px a11y, and VI/EN i18n parity', () => {
  it('enforces SPDX headers, zero console.*, zero em dashes, and Hermes-safe regexes on voice capture sources', () => {
    const root = join(import.meta.dirname, '..', 'src', 'screens', 'teamwork');
    const modelSource = readFileSync(join(root, 'voice-capture-model.ts'), 'utf8');
    const sheetSource = readFileSync(join(root, 'QuickCaptureSheet.tsx'), 'utf8');

    for (const src of [modelSource, sheetSource]) {
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(src).not.toContain('\u2014');
      // Hermes regex safety: no Unicode property escapes or lookbehinds in regexes
      expect(src).not.toMatch(/\\p\{/);
      expect(src).not.toMatch(/\(\?<[=!]/);
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(src).not.toMatch(/WebView|Linking\.openURL|InAppBrowser/);
    }

    // Zero auto-spend & note protection: onStructureVoice is only invoked inside explicit handleStructureTap
    const structureCalls = sheetSource.match(/onStructureVoice\(/g) ?? [];
    expect(structureCalls).toHaveLength(1);
    expect(sheetSource).toContain('handleStructureTap');
    expect(sheetSource).toContain("if (voiceAiResult.source !== 'ai' || voiceTarget === 'note') return;");
    expect(sheetSource).toContain("if (resolved.target === 'note')");
    expect(sheetSource).toContain("if (voiceAiResult?.source !== 'ai' && transcript.trim().length > 0)");
    expect(sheetSource).toContain('onClearVoicePendingRetryRef.current?.()');
    expect(sheetSource).toContain('cleanDraft.dueTime !== null');
    expect(sheetSource).toContain("const speechBusy = speechState === 'starting' || speechState === 'listening';");
    expect(sheetSource).toContain('editable={!submitting && !speechBusy}');
    expect(sheetSource).toContain(
      "effectiveTarget === 'project_task' &&\n      draft.target === 'project_task'",
    );
    expect(sheetSource).toContain(
      "effectiveTarget === 'todo' && draft.target === 'todo'",
    );
    expect(sheetSource).toContain('ChoiceChip');
    expect(sheetSource).toContain('PrimaryButton');
    expect(sheetSource).toContain('SecondaryButton');
    expect(VOICE_TRANSCRIPT_MAX).toBe(2000);
    expect(VOICE_TITLE_MAX).toBe(300);
  });

  it('fences pending online retries against mid-request unmount and binds them to exact draft signature', () => {
    const tracker = createVoicePendingRetryTracker();
    const draftA = {
      target: 'todo' as const,
      title: 'Gọi khách A',
      description: '',
      dueOn: '2026-12-23',
      dueTime: '14:30',
      todoPriority: 1 as const,
      projectPriority: 'urgent' as const,
      projectId: null,
      listId: LIST_OPS_ID,
      checklist: [],
    };
    const draftB = { ...draftA, title: 'Gọi khách B' };
    const sigA = computeVoiceDraftSignature('s|org|u1', draftA);
    const sigB = computeVoiceDraftSignature('s|org|u1', draftB);

    // 1. Mid-request unmount calls clear() -> late offline timeout must NOT arm pending retry
    const attempt1 = tracker.beginAttempt();
    tracker.clear();
    expect(tracker.markAmbiguousTimeout(attempt1, sigA)).toBe(false);
    expect(tracker.pendingSignatures().size).toBe(0);
    expect(tracker.matchesPending(sigA)).toBe(false);

    // 2. Live timeout arms retry ONLY for sigA, and keeps sigA's idempotencyKey even if sigB is tried
    let counter = 0;
    const mint = () => `key-${++counter}`;
    const keyA1 = tracker.resolveKey(sigA, mint);
    const attempt2 = tracker.beginAttempt();
    expect(tracker.markAmbiguousTimeout(attempt2, sigA)).toBe(true);
    expect(tracker.matchesPending(sigA)).toBe(true);
    expect(tracker.matchesPending(sigB)).toBe(false);
    const keyB = tracker.resolveKey(sigB, mint);
    expect(keyB).not.toBe(keyA1);
    // Reverting to draft A still reuses keyA1 and remains pending!
    expect(tracker.resolveKey(sigA, mint)).toBe(keyA1);
    expect(tracker.matchesPending(sigA)).toBe(true);

    // 3. Explicit clear resets pending retry and keys cleanly
    tracker.clear();
    expect(tracker.matchesPending(sigA)).toBe(false);
    expect(tracker.resolveKey(sigA, mint)).not.toBe(keyA1);
  });

  it('maintains full VI/EN parity, identical placeholders, zero em/en dashes, and zero assistant/tro ly wording', () => {
    const viKeys = Object.keys(TEAMWORK_MESSAGES_VI).filter((k) => k.startsWith('teamwork.voice.'));
    const enKeys = Object.keys(TEAMWORK_MESSAGES_EN).filter((k) => k.startsWith('teamwork.voice.'));
    expect(viKeys.length).toBeGreaterThanOrEqual(45);
    expect(viKeys).toEqual(enKeys);

    const placeholders = (text: string) =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

    for (const key of viKeys) {
      const viText = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enText = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(viText.trim().length, `empty vi ${key}`).toBeGreaterThan(0);
      expect(enText.trim().length, `empty en ${key}`).toBeGreaterThan(0);
      expect(placeholders(viText), `placeholders ${key}`).toEqual(placeholders(enText));
      expect(viText, `dash vi ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enText, `dash en ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viText, `no tro ly ${key}`).not.toMatch(/trợ\s*lý/i);
      expect(enText, `no assistant ${key}`).not.toMatch(/\bassistant\b/i);
      expect(viText, `no coworker chat ${key}`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });
});
