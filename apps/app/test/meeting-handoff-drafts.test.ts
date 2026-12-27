// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for apps/app/src/lib/meeting-handoff-drafts.ts (Initiative 4M-1, #13103):
// RBAC allowlist, module gating, ADR-0047 published-only boundary, redacted transcript line exclusion,
// [mm:ss] highlight resolution, linear-time VI/EN eSign template matcher, QUOTE_TEXT_MAX clamping,
// Project Task deep-link assembly, checklist parsing, date validation, and VI/EN copy hygiene.
import { describe, expect, it } from 'vitest';
import {
  QUOTE_TEXT_MAX,
  SIGN_STARTER_TEMPLATE_KINDS,
  TASK_CHECKLIST_STEPS_MAX,
  type ActionItemView,
  type Highlight,
  type MeetingLink,
  type MeetingResults,
  type TranscriptSegment,
} from '@ludy/kernel-contract';
import {
  assembleEsignReferenceBrief,
  assembleEsignReferenceBriefWithMeta,
  assembleProjectTaskDraft,
  assembleQuoteDraftNotes,
  assembleQuoteDraftNotesWithMeta,
  buildHandoffCrmContacts,
  buildHandoffEvidenceBundle,
  buildMeetingTimestampPath,
  clampCodePointText,
  createHandoffUuid,
  extractLinkedHandoffTargets,
  foldHandoffSearchText,
  formatTimestampMmSs,
  getMeetingHandoffCopy,
  handoffDayToDueIso,
  isHandoffWritableRole,
  isRedactedTranscriptText,
  normalizeHandoffIsoDay,
  parseProjectTaskChecklist,
  resolveHandoffLocale,
  sanitizeHandoffLine,
  sanitizeHandoffMultiline,
  suggestSignTemplateKind,
  visibleHandoffKinds,
} from '../src/lib/meeting-handoff-drafts.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000101';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_ID = '22222222-2222-4222-8222-222222222222';
const DEAL_ID = '33333333-3333-4333-8333-333333333333';
const PROJECT_ID = '44444444-4444-4444-8444-444444444444';

function makeActionItem(over: Partial<ActionItemView> = {}): ActionItemView {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    stage: 'published',
    status: 'suggested',
    title: 'Gửi báo giá gói phần mềm Q1',
    who: 'Minh An',
    whoUserId: USER_ID,
    when: '30/12',
    whenDate: '2026-12-30',
    transcriptSeconds: 75,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...over,
  };
}

function makeSegment(over: Partial<TranscriptSegment> = {}): TranscriptSegment {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    startSeconds: 65,
    endSeconds: 80,
    speakerLabel: 'Nguyễn Minh An',
    text: 'Khách hàng chốt phạm vi triển khai trong tháng 1.',
    stage: 'published',
    corrected: false,
    source: 'ludy',
    ...over,
  };
}

function makeHighlight(over: Partial<Highlight> = {}): Highlight {
  return {
    id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
    startSeconds: 65,
    endSeconds: 80,
    mine: true,
    markedBy: null,
    ...over,
  };
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID,
    isRecorder: true,
    published: {
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      feature: 'manual',
      stage: 'published',
      summary: 'Tóm tắt đã công bố.',
      decisions: ['Chốt phạm vi 3 phân hệ CRM, Ký số và Dự án', 'Áp dụng thời hạn thanh toán 15 ngày'],
      tainted: false,
    },
    draft: {
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
      feature: 'manual',
      stage: 'draft',
      summary: 'Ghi chú nháp nội bộ tuyệt mật không được rò rỉ.',
      decisions: ['Quyết định nháp nội bộ bí mật'],
      tainted: false,
    },
    items: [
      makeActionItem({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', stage: 'published', title: 'Gửi báo giá chi tiết' }),
      makeActionItem({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', stage: 'draft', title: 'Việc nháp riêng của người ghi' }),
      makeActionItem({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', stage: 'published', status: 'dismissed', title: 'Đã bỏ qua' }),
      makeActionItem({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
        stage: 'published',
        status: 'accepted',
        taskId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        title: 'Đã có công việc',
      }),
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

describe('meeting-handoff-drafts pure engine (#13103)', () => {
  it('enforces fail-closed RBAC allowlist and module visibility filtering', () => {
    expect(isHandoffWritableRole('owner')).toBe(true);
    expect(isHandoffWritableRole('admin')).toBe(true);
    expect(isHandoffWritableRole('member')).toBe(true);
    expect(isHandoffWritableRole('viewer')).toBe(false);
    expect(isHandoffWritableRole('')).toBe(false);
    expect(isHandoffWritableRole(null)).toBe(false);
    expect(isHandoffWritableRole(undefined)).toBe(false);
    expect(isHandoffWritableRole('guest')).toBe(false);

    expect(visibleHandoffKinds({ crm: true, sign: true, projects: true })).toEqual(['quote', 'esign', 'project_task']);
    expect(visibleHandoffKinds({ crm: true, sign: false, projects: true })).toEqual(['quote', 'project_task']);
    expect(visibleHandoffKinds({ crm: false, sign: true, projects: false })).toEqual(['esign']);
    expect(visibleHandoffKinds({ crm: false, sign: false, projects: false })).toEqual([]);
  });

  it('resolves locales and provides zero-em-dash VI/EN copy with exact required Vietnamese button labels', () => {
    expect(resolveHandoffLocale('vi')).toBe('vi');
    expect(resolveHandoffLocale('vi-VN')).toBe('vi');
    expect(resolveHandoffLocale('en-US')).toBe('en');
    expect(resolveHandoffLocale(undefined)).toBe('en');

    const vi = getMeetingHandoffCopy('vi');
    const en = getMeetingHandoffCopy('en');

    expect(vi.buttons.quote).toBe('Tạo nháp Báo giá');
    expect(vi.buttons.esign).toBe('Soạn Hợp đồng ký số');
    expect(vi.buttons.project_task).toBe('Tạo Công việc dự án');

    // Verify all starter template kinds have VI and EN labels and zero em dashes exist anywhere.
    for (const kind of SIGN_STARTER_TEMPLATE_KINDS) {
      expect(vi.templateKindLabels[kind].length).toBeGreaterThan(0);
      expect(en.templateKindLabels[kind].length).toBeGreaterThan(0);
    }

    const serialized = JSON.stringify({ vi, en });
    expect(serialized).not.toContain('\u2014');
    expect(serialized).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty|Vy)/i);
  });

  it('detects redacted and empty transcript lines including Vietnamese marks, English marks, and look-alike brackets', () => {
    expect(isRedactedTranscriptText('')).toBe(true);
    expect(isRedactedTranscriptText('   \t\n  ')).toBe(true);
    expect(isRedactedTranscriptText('Số điện thoại là [đã ẩn: số điện thoại] nhé.')).toBe(true);
    expect(isRedactedTranscriptText('Email: [đã ẩn: email]')).toBe(true);
    expect(isRedactedTranscriptText('CCCD: \uff3bđã ẩn: CCCD\uff3d')).toBe(true);
    expect(isRedactedTranscriptText('Account [REDACTED: bank_account]')).toBe(true);
    expect(isRedactedTranscriptText('Line [redacted]')).toBe(true);
    expect(isRedactedTranscriptText('Khách hàng đồng ý ký hợp đồng dịch vụ 12 tháng.')).toBe(false);
  });

  it('enforces ADR-0047 published-only boundary for external Quote/eSign and strips redacted transcript highlights', () => {
    const results = makeResults();
    const highlights: Highlight[] = [
      makeHighlight({ id: 'hl-clean', startSeconds: 65, endSeconds: 80 }),
      makeHighlight({ id: 'hl-redacted', startSeconds: 120, endSeconds: 130 }),
      makeHighlight({ id: 'hl-draft', startSeconds: 180, endSeconds: 190 }),
      makeHighlight({ id: 'hl-empty', startSeconds: 240, endSeconds: 250 }),
    ];
    const segments: TranscriptSegment[] = [
      makeSegment({ id: 's1', startSeconds: 65, endSeconds: 80, stage: 'published', text: 'Chốt giá ưu đãi cho gói năm.' }),
      makeSegment({ id: 's2', startSeconds: 120, endSeconds: 130, stage: 'published', text: 'Gửi qua [đã ẩn: email] và [đã ẩn: số điện thoại].' }),
      makeSegment({ id: 's3', startSeconds: 180, endSeconds: 190, stage: 'draft', text: 'Dòng nháp chưa công bố của người ghi.' }),
      makeSegment({ id: 's4', startSeconds: 240, endSeconds: 250, stage: 'published', text: '   ' }),
    ];

    const quoteBundle = buildHandoffEvidenceBundle({
      kind: 'quote',
      isRecorder: true,
      results,
      highlights,
      segments,
    });

    // Never leaks draft decisions, draft action items, draft transcript lines, or redacted lines.
    expect(quoteBundle.decisions.map((d) => d.text)).toEqual([
      'Chốt phạm vi 3 phân hệ CRM, Ký số và Dự án',
      'Áp dụng thời hạn thanh toán 15 ngày',
    ]);
    expect(quoteBundle.decisions.map((d) => d.text).join(' ')).not.toContain('bí mật');
    expect(quoteBundle.actionItems.map((i) => i.title)).toEqual(['Gửi báo giá chi tiết']);
    expect(quoteBundle.highlights).toHaveLength(1);
    expect(quoteBundle.highlights[0]?.highlightId).toBe('hl-clean');
    expect(quoteBundle.highlights[0]?.timestampLabel).toBe('01:05');

    // Project Task ALSO enforces published-only boundary (ADR-0047 section 8) so unreviewed AI drafts never lose taint on create.
    const taskBundleRecorder = buildHandoffEvidenceBundle({
      kind: 'project_task',
      isRecorder: true,
      results,
      highlights,
      segments,
    });
    expect(taskBundleRecorder.actionItems.map((i) => i.title)).toEqual(['Gửi báo giá chi tiết']);
    expect(taskBundleRecorder.highlights.map((h) => h.highlightId)).toEqual(['hl-clean']);

    // Non-recorder reader also sees only published, non-redacted items and highlights.
    const taskBundleReader = buildHandoffEvidenceBundle({
      kind: 'project_task',
      isRecorder: false,
      results,
      highlights,
      segments,
    });
    expect(taskBundleReader.actionItems.map((i) => i.title)).toEqual(['Gửi báo giá chi tiết']);
    expect(taskBundleReader.highlights.map((h) => h.highlightId)).toEqual(['hl-clean']);
  });

  it('matches starter eSign template kinds deterministically in VI and EN without backtracking regexes', () => {
    expect(suggestSignTemplateKind('Họp chốt biên bản nghiệm thu và thanh lý hợp đồng Q4').kind).toBe(
      'combined_acceptance_liquidation',
    );
    expect(suggestSignTemplateKind('Trao đổi ký thỏa thuận bảo mật NDA trước khi gửi tài liệu').kind).toBe(
      'nda_mutual',
    );
    expect(suggestSignTemplateKind('Ký hợp đồng thuê văn phòng tầng 8').kind).toBe('office_house_lease');
    expect(suggestSignTemplateKind('Bàn giao tài sản máy tính cho nhân sự mới').kind).toBe('employee_asset_handover');
    expect(suggestSignTemplateKind('Independent contractor agreement for frontend sprint').kind).toBe(
      'freelancer_contract',
    );
    expect(suggestSignTemplateKind('Hợp đồng mua bán hàng hóa thiết bị y tế').kind).toBe('goods_purchase');
    expect(suggestSignTemplateKind('Họp giao ban tuần tổng kết tiến độ sản phẩm').matched).toBe(false);
    expect(suggestSignTemplateKind('Họp giao ban tuần tổng kết tiến độ sản phẩm').kind).toBe('service_agreement');

    // Verify linear-time performance on pathological long repeated input.
    const longCorpus = `${'nghiem '.repeat(5000)} hop dong dich vu`;
    const startMs = Date.now();
    const res = suggestSignTemplateKind(longCorpus);
    expect(res.kind).toBe('service_agreement');
    expect(Date.now() - startMs).toBeLessThan(200);
  });

  it('assembles Quote notes clamped to QUOTE_TEXT_MAX, reserves space for citations, flags truncation, and never splits UTF-16 surrogate pairs', () => {
    const longDecision = 'Chốt điều khoản giao hàng đợt 1 kèm bảo hành 12 tháng '.repeat(5);
    const decisions = Array.from({ length: 12 }, (_, idx) => ({
      id: `decision:${idx}`,
      index: idx,
      text: `${idx + 1}. ${longDecision}`,
    }));
    const meta = assembleQuoteDraftNotesWithMeta({
      locale: 'vi',
      meetingTitle: 'Họp báo giá Minh Châu',
      decisions,
      actionItems: [],
      highlights: [
        {
          id: 'highlight:1',
          highlightId: '1',
          startSeconds: 125,
          endSeconds: 140,
          timestampLabel: '02:05',
          speakerLabel: 'Lan Anh',
          text: 'Xác nhận áp dụng chiết khấu cho đơn đặt hàng đầu năm.',
          stage: 'published',
        },
      ],
    });

    expect(meta.truncated).toBe(true);
    expect(meta.notes.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
    expect(meta.notes).toContain('Tham chiếu cuộc họp: Họp báo giá Minh Châu');
    // Timestamped citation is preserved even when decisions alone exceed QUOTE_TEXT_MAX.
    expect(meta.notes).toContain('[02:05]');
    expect(assembleQuoteDraftNotes({ locale: 'vi', meetingTitle: 'Họp báo giá Minh Châu', decisions, actionItems: [], highlights: [] }).length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);

    // Surrogate pair boundary clamping check.
    const emojiText = 'AB😀CD';
    expect(clampCodePointText(emojiText, 3)).toBe('AB');
    expect(clampCodePointText(emojiText, 4)).toBe('AB😀');
  });

  it('assembles cited eSign reference brief and Project Task draft with /meetings/$id?t=<sec> links', () => {
    const brief = assembleEsignReferenceBrief({
      locale: 'vi',
      meetingTitle: 'Họp ký NDA với Minh Châu',
      templateLabel: 'Thỏa thuận bảo mật hai chiều (NDA)',
      partyLabels: ['Công ty TNHH Minh Châu'],
      dealLabel: 'Gói ERP 2026',
      decisions: [{ id: 'decision:0', index: 0, text: 'Bảo mật dữ liệu khách hàng trong 24 tháng' }],
      actionItems: [],
      highlights: [
        {
          id: 'highlight:1',
          highlightId: '1',
          startSeconds: 85,
          endSeconds: 95,
          timestampLabel: '01:25',
          speakerLabel: 'An',
          text: 'Hai bên thống nhất ký NDA trước thứ Sáu.',
          stage: 'published',
        },
      ],
    });
    expect(brief).toContain('Thỏa thuận bảo mật hai chiều (NDA)');
    expect(brief).toContain('[01:25] An: "Hai bên thống nhất ký NDA trước thứ Sáu."');

    // Long eSign brief reserves space for citations and reports truncated: true without cutting mid-line.
    const longEsignDecisions = Array.from({ length: 18 }, (_, idx) => ({
      id: `decision:${idx}`,
      index: idx,
      text: `${idx + 1}. ${'Điều khoản bảo mật dữ liệu khách hàng và phạt vi phạm hợp đồng '.repeat(4)}`,
    }));
    const esignMeta = assembleEsignReferenceBriefWithMeta({
      locale: 'vi',
      meetingTitle: 'Họp ký NDA với Minh Châu',
      templateLabel: 'Thỏa thuận bảo mật hai chiều (NDA)',
      partyLabels: ['Công ty TNHH Minh Châu'],
      dealLabel: 'Gói ERP 2026',
      decisions: longEsignDecisions,
      actionItems: [],
      highlights: [
        {
          id: 'highlight:1',
          highlightId: '1',
          startSeconds: 85,
          endSeconds: 95,
          timestampLabel: '01:25',
          speakerLabel: 'An',
          text: 'Hai bên thống nhất ký NDA trước thứ Sáu.',
          stage: 'published',
        },
      ],
    });
    expect(esignMeta.truncated).toBe(true);
    expect(esignMeta.text).toContain('[01:25]');

    const taskDraft = assembleProjectTaskDraft({
      locale: 'vi',
      slug: 'acme',
      meetingId: MEETING_ID,
      meetingTitle: 'Họp triển khai ERP',
      decisions: [{ id: 'decision:0', index: 0, text: 'Chốt mốc nghiệm thu giai đoạn 1' }],
      actionItems: [
        {
          id: 'item:1',
          itemId: '1',
          title: 'Hoàn thiện tài liệu phân quyền',
          who: 'Minh An',
          whenDate: '2026-12-30',
          transcriptSeconds: 75,
          stage: 'published',
        },
      ],
      highlights: [
        {
          id: 'highlight:1',
          highlightId: '1',
          startSeconds: 185,
          endSeconds: 200,
          timestampLabel: '03:05',
          speakerLabel: 'Trưởng dự án',
          text: 'Cần hoàn tất trước kỳ chốt sổ tháng 1.',
          stage: 'published',
        },
      ],
    });

    expect(taskDraft.title).toBe('Hoàn thiện tài liệu phân quyền');
    expect(taskDraft.dueDate).toBe('2026-12-30');
    expect(taskDraft.description).toContain(`[01:15] /acme/meetings/${MEETING_ID}?t=75`);
    expect(taskDraft.description).toContain(`[03:05] Trưởng dự án: "Cần hoàn tất trước kỳ chốt sổ tháng 1." (/acme/meetings/${MEETING_ID}?t=185)`);
    expect(taskDraft.description).toContain('\n\n');
    expect(taskDraft.checklistText).toBe('Hoàn thiện tài liệu phân quyền');
    expect(buildMeetingTimestampPath('acme', MEETING_ID, 92.8)).toBe(`/acme/meetings/${MEETING_ID}?t=92`);
    expect(buildMeetingTimestampPath('acme', MEETING_ID, 92.8, 'https://app.ludy.vn')).toBe(
      `https://app.ludy.vn/acme/meetings/${MEETING_ID}?t=92`,
    );
  });

  it('validates dates, parses checklist steps safely, formats timestamps, sanitizes BiDi controls, and generates distinct UUIDs', () => {
    expect(formatTimestampMmSs(0)).toBe('00:00');
    expect(formatTimestampMmSs(65)).toBe('01:05');
    expect(formatTimestampMmSs(3665)).toBe('01:01:05');
    expect(formatTimestampMmSs(-5)).toBe('00:00');

    expect(normalizeHandoffIsoDay('2026-12-31')).toBe('2026-12-31');
    expect(normalizeHandoffIsoDay('2026-02-30')).toBeNull();
    expect(normalizeHandoffIsoDay('invalid')).toBeNull();
    expect(handoffDayToDueIso('2026-12-31')).toBe('2026-12-31T10:00:00.000Z');
    expect(handoffDayToDueIso('2026-02-30')).toBeUndefined();

    const parsedChecklist = parseProjectTaskChecklist('- Bước 1\n[ ] Bước 2\n- [ ] Bước 3\n- [x] Bước 4\n\n* Bước 5');
    expect(parsedChecklist).toEqual([
      { text: 'Bước 1', done: false },
      { text: 'Bước 2', done: false },
      { text: 'Bước 3', done: false },
      { text: 'Bước 4', done: false },
      { text: 'Bước 5', done: false },
    ]);

    const hugeList = Array.from({ length: TASK_CHECKLIST_STEPS_MAX + 10 }, (_, idx) => `Step ${idx + 1}`).join('\n');
    expect(parseProjectTaskChecklist(hugeList)).toHaveLength(TASK_CHECKLIST_STEPS_MAX);

    expect(sanitizeHandoffLine('Hello\u202EWorld\u0000!')).toBe('HelloWorld!');
    expect(sanitizeHandoffMultiline('Line 1\r\n\u200B\nLine 2')).toBe('Line 1\n\nLine 2');
    expect(sanitizeHandoffMultiline('Para 1\n\n\n\nPara 2\n\n')).toBe('Para 1\n\nPara 2');
    expect(foldHandoffSearchText('Đánh giá Hợp Đồng Dịch Vụ!')).toBe('danh gia hop dong dich vu');

    const k1 = createHandoffUuid();
    const k2 = createHandoffUuid(k1);
    expect(k1).not.toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    const links: MeetingLink[] = [
      { id: 'l1', meetingId: MEETING_ID, kind: 'party', targetId: PARTY_ID, label: 'Minh Châu', createdBy: USER_ID, createdAt: '2026-12-25T00:00:00Z' },
      { id: 'l2', meetingId: MEETING_ID, kind: 'deal', targetId: DEAL_ID, label: 'Gói ERP', createdBy: USER_ID, createdAt: '2026-12-25T00:00:00Z' },
      { id: 'l3', meetingId: MEETING_ID, kind: 'project', targetId: PROJECT_ID, label: 'Dự án ERP', createdBy: USER_ID, createdAt: '2026-12-25T00:00:00Z' },
    ];
    const extracted = extractLinkedHandoffTargets(links);
    expect(extracted.deal?.targetId).toBe(DEAL_ID);
    expect(extracted.project?.targetId).toBe(PROJECT_ID);
    expect(extracted.parties).toHaveLength(1);

    const contacts = buildHandoffCrmContacts({
      linkedParties: extracted.parties,
      searchedParties: [{ id: PARTY_ID, name: 'Công ty TNHH Minh Châu', kind: 'organization', taxCode: '0312345678' }],
      fallbackLabel: 'Bản ghi',
    });
    expect(contacts).toEqual([
      { id: PARTY_ID, name: 'Công ty TNHH Minh Châu', kind: 'organization', taxCode: '0312345678' },
    ]);
  });
});
