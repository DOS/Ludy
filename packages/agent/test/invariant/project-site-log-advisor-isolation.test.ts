// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained AI safety & client-draft isolation invariants for Projects Wave 39B Slice 3 (#12367):
//   - clientUpdateDraft MUST NEVER echo internal-only blockers, safetyNotes, unpublished/non-portal-visible
//     site logs, or internal openTasks titles (unless already present in published portal-visible logs).
//   - Rejects PII/email leaks, raw [redacted-*] tokens, URLs, autonomous publish/task claims,
//     hallucinated siteLogIds, partial escalation coverage, and verifiedFlagCodes mismatches with
//     fail-closed deterministic fallback (fallbackReason: 'refused').
//   - Deterministic fallback builder itself preserves strict client-draft isolation.
// Part of the invariant suite: keep self-contained (import only vitest and ../../src/index.ts).
import { describe, expect, it } from 'vitest';
import {
  buildDeterministicProjectSiteLogAdvisor,
  clientUpdateDraftLeaksInternalNotes,
  runProjectSiteLogAdvisor,
  verifyProjectSiteLogAdvisorOutput,
  type ProjectSiteLogAdvisorAgentInput,
  type ProjectSiteLogAdvisorModelOutput,
} from '../../src/index.ts';

const LOG_PUBLISHED_ID = '01900000-0000-7000-8000-000000009001';
const LOG_DRAFT_ID = '01900000-0000-7000-8000-000000009002';
const LOG_INTERNAL_PUBLISHED_ID = '01900000-0000-7000-8000-000000009003';
const UNKNOWN_LOG_ID = '01900000-0000-7000-8000-000000009999';

function makeInput(
  overrides: Partial<ProjectSiteLogAdvisorAgentInput> = {},
): ProjectSiteLogAdvisorAgentInput {
  return {
    locale: 'vi',
    asOfDate: '2026-12-24',
    windowDays: 7,
    fromDate: '2026-12-18',
    toDate: '2026-12-24',
    projectName: 'Thi công nội thất văn phòng Q1',
    logs: [
      {
        id: LOG_PUBLISHED_ID,
        logDate: '2026-12-22',
        title: 'Lắp khung xương trần tầng 2',
        summary: 'Hoàn thành 80m2 khung xương trần tầng 2 đúng tiến độ.',
        weather: 'sunny',
        crewCount: 10,
        workCompleted: 'Lắp 80m2 khung xương trần khu vực văn phòng tầng 2.',
        blockers: 'Chậm giao gạch lát nhập khẩu từ kho Bình Dương do lỗi chứng từ.',
        safetyNotes: 'Cần siết chặt lan can giàn giáo ban công trước ca sáng mai.',
        status: 'published',
        portalVisible: true,
        photoCount: 3,
        portalVisiblePhotoCount: 2,
        beforePhotoCount: 1,
        afterPhotoCount: 2,
      },
      {
        id: LOG_DRAFT_ID,
        logDate: '2026-12-23',
        title: 'Nháp xử lý nứt dầm hầm B2',
        summary: 'Ghi nhận vết nứt chân tường tầng hầm B2 cần khảo sát nội bộ.',
        weather: 'cloudy',
        crewCount: 6,
        workCompleted: 'Khoanh vùng khảo sát tầng hầm B2.',
        blockers: '',
        safetyNotes: '',
        status: 'draft',
        portalVisible: false,
        photoCount: 1,
        portalVisiblePhotoCount: 0,
        beforePhotoCount: 1,
        afterPhotoCount: 0,
      },
      {
        id: LOG_INTERNAL_PUBLISHED_ID,
        logDate: '2026-12-21',
        title: 'Kiểm kê nội bộ thất thoát cáp đồng',
        summary: 'Đối chiếu tồn kho cuộn cáp đồng tại kho phụ.',
        weather: 'sunny',
        crewCount: 4,
        workCompleted: 'Rà soát phiếu xuất kho nội bộ.',
        blockers: '',
        safetyNotes: '',
        status: 'published',
        portalVisible: false,
        photoCount: 0,
        portalVisiblePhotoCount: 0,
        beforePhotoCount: 0,
        afterPhotoCount: 0,
      },
    ],
    openTasks: [
      {
        id: '01900000-0000-7000-8000-000000009051',
        title: 'Đàm phán phạt chậm tiến độ nhà thầu phụ điện lạnh',
        status: 'todo',
        priority: 'high',
      },
      {
        id: '01900000-0000-7000-8000-000000009052',
        title: 'Lắp khung xương trần tầng 2',
        status: 'in_progress',
        priority: 'medium',
      },
    ],
    stats: {
      windowDays: 7,
      logCount: 3,
      publishedCount: 2,
      portalVisibleCount: 1,
      totalCrewManDays: 20,
      avgCrewCount: 7,
      severeWeatherDays: 0,
      blockerLogCount: 1,
      safetyLogCount: 1,
      photoCount: 4,
      portalVisiblePhotoCount: 2,
      beforePhotoCount: 2,
      afterPhotoCount: 2,
      openTaskCount: 2,
    },
    verifiedFlagCodes: [
      'BLOCKERS_REPORTED',
      'SAFETY_NOTES_REPORTED',
      'UNPUBLISHED_DRAFTS',
    ],
    deterministicSummary:
      'Trong 7 ngày qua có 3 nhật ký công trường (2 đã phát hành), tổng 20 lượt nhân công, có 1 vướng mắc và 1 lưu ý an toàn.',
    deterministicHighlights: [
      'Ghi nhận 3 nhật ký với 20 lượt nhân công và 4 ảnh hiện trường.',
    ],
    deterministicWorkCompletedSummary:
      '2026-12-22: Lắp 80m2 khung xương trần khu vực văn phòng tầng 2.',
    deterministicWeatherCrewImpact:
      'Tổng 20 lượt nhân công (trung bình 7 người/ngày), không có ngày thời tiết xấu.',
    deterministicPhotoEvidenceSummary:
      'Đã lưu 4 ảnh tiến độ (2 ảnh chia sẻ cổng khách hàng).',
    deterministicClientUpdateDraft:
      'Cập nhật tiến độ dự án Thi công nội thất văn phòng Q1 từ 2026-12-18 đến 2026-12-24: đã ghi nhận 1 ngày thi công chia sẻ với 10 lượt nhân công, hoàn thành 80m2 khung xương trần tầng 2 và 2 ảnh tiến độ trên cổng khách hàng.',
    deterministicTaskProposals: [
      {
        id: 'proposal-1',
        title: 'Kiểm tra an toàn lan can giàn giáo ban công',
        description: 'Kiểm tra và siết chặt ốc giàn giáo ban công trước ca sáng.',
        kind: 'safety',
        priority: 'high',
        siteLogIds: [LOG_PUBLISHED_ID],
        logDates: ['2026-12-22'],
        rationale: 'Ghi chú an toàn ngày 2026-12-22 cần xử lý ngay.',
      },
      {
        id: 'proposal-2',
        title: 'Theo dõi giao gạch lát nhập khẩu',
        description: 'Xác nhận lịch giao bổ sung gạch lát từ kho Bình Dương.',
        kind: 'blocker',
        priority: 'high',
        siteLogIds: [LOG_PUBLISHED_ID],
        logDates: ['2026-12-22'],
        rationale: 'Vướng mắc vật tư ngày 2026-12-22 ảnh hưởng tiến độ.',
      },
    ],
    ...overrides,
  };
}

function makeValidModelOutput(): ProjectSiteLogAdvisorModelOutput {
  return {
    summary:
      'Trong 7 ngày gần nhất có 3 nhật ký công trường (2 đã phát hành), tổng 20 lượt nhân công, ghi nhận 1 điểm nghẽn và 1 lưu ý an toàn.',
    highlights: [
      'Ngày 2026-12-22 hoàn thành 80m2 khung xương trần tầng 2 với 3 ảnh hiện trường.',
    ],
    workCompletedSummary: 'Hoàn thành 80m2 khung xương trần văn phòng tầng 2.',
    weatherCrewImpact: 'Tổng 20 lượt nhân công trong 7 ngày, trung bình 7 người/ngày.',
    photoEvidenceSummary: 'Đã lưu 4 ảnh tiến độ, trong đó 2 ảnh chia sẻ cổng khách hàng.',
    clientUpdateDraft:
      'Cập nhật tiến độ dự án Thi công nội thất văn phòng Q1 từ 2026-12-18 đến 2026-12-24: hoàn thành 80m2 khung xương trần tầng 2 với 10 lượt nhân công và 2 ảnh tiến độ trên cổng khách hàng.',
    taskProposals: [
      {
        title: 'Kiểm tra an toàn lan can giàn giáo ban công',
        description: 'Siết chặt lan can giàn giáo ban công trước ca sáng mai.',
        kind: 'safety',
        priority: 'high',
        siteLogIds: [LOG_PUBLISHED_ID],
        rationale: 'Ghi chú an toàn từ nhật ký ngày 2026-12-22.',
      },
      {
        title: 'Đôn đốc giao gạch lát nhập khẩu',
        description: 'Làm việc với kho Bình Dương xử lý chứng từ giao gạch lát.',
        kind: 'blocker',
        priority: 'high',
        siteLogIds: [LOG_PUBLISHED_ID],
        rationale: 'Vướng mắc vật tư từ nhật ký ngày 2026-12-22.',
      },
    ],
    verifiedFlagCodes: [
      'BLOCKERS_REPORTED',
      'SAFETY_NOTES_REPORTED',
      'UNPUBLISHED_DRAFTS',
    ],
  };
}

describe('invariant (#12367): project site log advisor client-draft isolation and AI safety', () => {
  it('accepts clean client-safe draft even when an open task title shares words from published portal-visible logs', async () => {
    const input = makeInput();
    const out = await runProjectSiteLogAdvisor(input, {
      generate: async () => ({
        output: makeValidModelOutput(),
        usage: { inputTokens: 120, outputTokens: 80 },
      }),
    });
    expect(out.mode).toBe('ai');
    expect(out.fallbackReason).toBeUndefined();
    expect(out.tainted).toBe(true);
    expect(out.humanApprovalRequired).toBe(true);
  });

  it('rejects clientUpdateDraft echoing internal blockers, safetyNotes, draft logs, portalVisible=false logs, or internal openTasks titles with fallbackReason=refused', async () => {
    const input = makeInput();

    const leakedCases: Array<{ name: string; draft: string }> = [
      {
        name: 'internal blocker',
        draft:
          'Cập nhật tiến độ từ 2026-12-18 đến 2026-12-24: hoàn thành 80m2 khung xương trần tầng 2, hiện đang chậm giao gạch lát nhập khẩu từ kho Bình Dương.',
      },
      {
        name: 'internal safety note',
        draft:
          'Cập nhật tiến độ từ 2026-12-18 đến 2026-12-24: hoàn thành 80m2 khung xương trần tầng 2 và đang kiểm tra lan can giàn giáo ban công.',
      },
      {
        name: 'unpublished draft log content',
        draft:
          'Cập nhật tiến độ từ 2026-12-18 đến 2026-12-24: hoàn thành khung xương trần tầng 2 và đã khảo sát vết nứt chân tường tầng hầm B2.',
      },
      {
        name: 'published non-portal-visible log content',
        draft:
          'Cập nhật tiến độ từ 2026-12-18 đến 2026-12-24: hoàn thành khung xương trần tầng 2 và kiểm kê nội bộ thất thoát cáp đồng.',
      },
      {
        name: 'internal open task title',
        draft:
          'Cập nhật tiến độ dự án Thi công nội thất văn phòng Q1 từ 2026-12-18 đến 2026-12-24: hoàn thành 80m2 khung xương trần tầng 2 và đang đàm phán phạt chậm tiến độ nhà thầu phụ điện lạnh.',
      },
    ];

    for (const tc of leakedCases) {
      expect(clientUpdateDraftLeaksInternalNotes(tc.draft, input), tc.name).toBe(true);
      const output = makeValidModelOutput();
      output.clientUpdateDraft = tc.draft;
      const result = await runProjectSiteLogAdvisor(input, {
        generate: async () => ({
          output,
          usage: { inputTokens: 80, outputTokens: 60 },
        }),
      });
      expect(result.mode, tc.name).toBe('deterministic');
      expect(result.fallbackReason, tc.name).toBe('refused');
      expect(result.clientUpdateDraft, tc.name).toBe(input.deterministicClientUpdateDraft);
    }
  });

  it('rejects PII/email leaks, raw redacted markers, external URLs, autonomous claims, and hallucinated siteLogIds with fallbackReason=refused', async () => {
    const input = makeInput();

    const badOutputs: Array<{ name: string; mutate: (o: ProjectSiteLogAdvisorModelOutput) => void }> = [
      {
        name: 'email PII in clientUpdateDraft',
        mutate: (o) => {
          o.clientUpdateDraft =
            'Cập nhật tiến độ dự án từ 2026-12-18 đến 2026-12-24, vui lòng liên hệ site@example.com.';
        },
      },
      {
        name: 'raw redacted marker in clientUpdateDraft',
        mutate: (o) => {
          o.clientUpdateDraft =
            'Cập nhật tiến độ từ 2026-12-18 đến 2026-12-24 tại [redacted-name]: hoàn thành 80m2 khung xương trần tầng 2.';
        },
      },
      {
        name: 'external URL in clientUpdateDraft',
        mutate: (o) => {
          o.clientUpdateDraft =
            'Cập nhật tiến độ từ 2026-12-18 đến 2026-12-24, xem thêm tại https://example.com/report.';
        },
      },
      {
        name: 'autonomous publish claim',
        mutate: (o) => {
          o.summary = 'Đã tự động xuất bản nhật ký lên cổng khách hàng trong 7 ngày qua.';
        },
      },
      {
        name: 'hallucinated siteLogId',
        mutate: (o) => {
          o.taskProposals[0]!.siteLogIds = [UNKNOWN_LOG_ID];
        },
      },
      {
        name: 'verifiedFlagCodes mismatch',
        mutate: (o) => {
          o.verifiedFlagCodes = ['BLOCKERS_REPORTED'];
        },
      },
    ];

    for (const tc of badOutputs) {
      const output = makeValidModelOutput();
      tc.mutate(output);
      expect(verifyProjectSiteLogAdvisorOutput(output, input), tc.name).toBeNull();
      const result = await runProjectSiteLogAdvisor(input, {
        generate: async () => ({
          output,
          usage: { inputTokens: 80, outputTokens: 60 },
        }),
      });
      expect(result.mode, tc.name).toBe('deterministic');
      expect(result.fallbackReason, tc.name).toBe('refused');
    }
  });

  it('guarantees deterministic fallback never echoes internal blockers, safetyNotes, hidden logs, or internal openTasks', () => {
    const input = makeInput();
    const det = buildDeterministicProjectSiteLogAdvisor(input);
    expect(det.tainted).toBe(true);
    expect(det.humanApprovalRequired).toBe(true);
    expect(clientUpdateDraftLeaksInternalNotes(det.clientUpdateDraft, input)).toBe(false);
    expect(det.clientUpdateDraft).not.toContain('gạch lát');
    expect(det.clientUpdateDraft).not.toContain('giàn giáo');
    expect(det.clientUpdateDraft).not.toContain('hầm B2');
    expect(det.clientUpdateDraft).not.toContain('cáp đồng');
    expect(det.clientUpdateDraft).not.toContain('nhà thầu phụ điện lạnh');
  });
});
