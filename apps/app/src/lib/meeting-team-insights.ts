// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic analytics, Vietnam UTC+7 calendar windowing, URL search parsing,
// constructive recorder leaderboard aggregation, plain-text executive digest formatting (AI off),
// and metadata-only Vy synthesis prompt builder for the Team Meeting Intelligence & Coaching Trends
// Dashboard (/$slug/meetings/insights, #12574). Zero React imports and zero extra RPCs.
import {
  MEETING_PLATFORMS,
  MEETING_SUMMARY_TEMPLATES,
  type DecisionRegister,
  type LoadSeries,
  type LoadSignal,
  type LoadWeek,
  type MeetingListItem,
  type MeetingPlatform,
  type MeetingSummaryTemplate,
  type OpenActionItemsResponse,
  type TrackerWeek,
} from '@ludy/kernel-contract';
import { scrubIds } from './meeting-series-workbench.ts';

export const INSIGHTS_WINDOWS = ['7d', '30d', '90d', 'all'] as const;
export type InsightsWindow = (typeof INSIGHTS_WINDOWS)[number];
export const DEFAULT_INSIGHTS_WINDOW: InsightsWindow = '30d';

export const INSIGHTS_PLATFORM_FILTERS = ['all', ...MEETING_PLATFORMS, 'in_app'] as const;
export type InsightsPlatformFilter = (typeof INSIGHTS_PLATFORM_FILTERS)[number];
type InsightsPlatformBucket = Exclude<InsightsPlatformFilter, 'all'>;

export const INSIGHTS_TEMPLATE_FILTERS = ['all', ...MEETING_SUMMARY_TEMPLATES, 'custom'] as const;
export type InsightsTemplateFilter = (typeof INSIGHTS_TEMPLATE_FILTERS)[number];
type InsightsTemplateBucket = MeetingSummaryTemplate;

type InsightsLocale = 'vi' | 'en';

export const INSIGHTS_MEETINGS_LIMIT = 200;
export const INSIGHTS_OPEN_ACTIONS_LIMIT = 50;
export const INSIGHTS_DECISIONS_LIMIT = 50;
export const INSIGHTS_VY_PROMPT_MAX_CHARS = 3000;

const RISK_MEETINGS_MAX = 5;
const LEADERBOARD_DIGEST_MAX = 8;
const TRACKER_DIGEST_MAX = 8;
const TRIM_DIGEST_MAX = 8;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RAW_UUID_RE = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const LINE_BREAK_RE = /[\t\n\r\v\f\u0085\u2028\u2029]/g;
const UNSAFE_UNICODE_RE = /[\p{Cc}\p{Cf}\p{Cs}\u{E0000}-\u{E007F}]/gu;
const WHITESPACE_RE = /\s+/g;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const EN_LOCALE_RE = /^en(?:-|$)/i;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface MeetingInsightsSearch {
  window?: InsightsWindow | undefined;
  recorder?: string | undefined;
  platform?: InsightsPlatformBucket | undefined;
  template?: InsightsTemplateBucket | undefined;
}

export interface InsightsFilterState {
  readonly window: InsightsWindow;
  readonly recorder: string;
  readonly platform: InsightsPlatformFilter;
  readonly template: InsightsTemplateFilter;
}

export interface InsightsMemberInfo {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email: string;
}

interface RecorderOption {
  readonly userId: string;
  readonly label: string;
}

interface InsightsBreakdownItem<K extends string> {
  readonly key: K;
  readonly count: number;
  readonly pct: number;
}

interface InsightsRiskMeeting {
  readonly id: string;
  readonly title: string;
  readonly status: MeetingListItem['status'];
  readonly heldAt: string;
  readonly openActionCount: number;
  readonly overdueCount: number;
  readonly hasRecording: boolean;
  readonly hasTranscript: boolean;
}

interface RecorderLeaderboardRow {
  readonly userId: string;
  readonly name: string;
  readonly meetingsCount: number;
  readonly totalMinutes: number;
  readonly transcriptCoveragePct: number;
  readonly crmProjectLinkagePct: number;
  readonly openActionsCount: number;
  readonly overdueActionsCount: number;
  readonly decisionsCount: number;
}

interface InsightsTrackerTerm {
  readonly id: string;
  readonly term: string;
  readonly count: number;
  readonly meetings: ReadonlyArray<{ readonly meetingId: string; readonly title: string; readonly count: number }>;
  readonly moreMeetings: number;
}

interface InsightsTrackerSignals {
  readonly weekStart: string;
  readonly weekEnd: string;
  readonly tracked: number;
  readonly meetings: number;
  readonly cut: boolean;
  readonly terms: readonly InsightsTrackerTerm[];
}

interface InsightsTrimSeries {
  readonly seriesId: string;
  readonly latestMeetingId: string;
  readonly title: string;
  readonly meetings: number;
  readonly averageMinutes: number;
  readonly soloMeetings: number;
  readonly withMinutes: number;
  readonly openItems: readonly number[];
  readonly signals: readonly LoadSignal[];
}

interface InsightsTrimSignals {
  readonly weekStart: string;
  readonly weekEnd: string;
  readonly meetings: number;
  readonly personMinutes: number;
  readonly series: readonly InsightsTrimSeries[];
  readonly seriesCut: boolean;
  readonly readCut: boolean;
}

interface TeamInsightsKpis {
  readonly meetingCount: number;
  readonly avgMeetingsPerWeek: number;
  readonly totalSeconds: number;
  readonly totalMinutes: number;
  readonly timedMeetingCount: number;
  readonly avgMinutesPerMeeting: number;
  readonly recordingCoverageCount: number;
  readonly recordingCoveragePct: number;
  readonly transcriptCoverageCount: number;
  readonly transcriptCoveragePct: number;
  readonly linkedCount: number;
  readonly linkedPct: number;
  readonly openActionsCount: number;
  readonly overdueActionsCount: number;
  readonly unassignedActionsCount: number;
  readonly decisionsCount: number;
  readonly meetingsWithDecisionsCount: number;
}

interface TeamInsightsRisks {
  readonly totalRiskMeetingsCount: number;
  readonly processingCount: number;
  readonly errorCount: number;
  readonly missingTranscriptCount: number;
  readonly followUpRiskCount: number;
  readonly unlinkedCustomerCount: number;
  readonly riskMeetings: readonly InsightsRiskMeeting[];
}

interface TeamInsightsSnapshot {
  readonly filters: InsightsFilterState;
  readonly todayDay: string;
  readonly windowStartDay: string | null;
  readonly totalLoadedMeetingsCount: number;
  readonly meetingsCapped: boolean;
  readonly actionsCapped: boolean;
  readonly decisionsCapped: boolean;
  readonly kpis: TeamInsightsKpis;
  readonly risks: TeamInsightsRisks;
  readonly platformBreakdown: ReadonlyArray<InsightsBreakdownItem<InsightsPlatformBucket>>;
  readonly templateBreakdown: ReadonlyArray<InsightsBreakdownItem<InsightsTemplateBucket>>;
  readonly leaderboard: readonly RecorderLeaderboardRow[];
  readonly trackerSignals: InsightsTrackerSignals | null;
  readonly trimSignals: InsightsTrimSignals | null;
}

interface TeamInsightsCopy {
  readonly entryButton: string;
  readonly pageTitle: string;
  readonly pageSubtitle: string;
  readonly backToMeetings: string;
  readonly openKnowledgeLink: string;
  readonly openReelLink: string;
  readonly viewerDeniedTitle: string;
  readonly viewerDeniedDesc: string;
  readonly filterWindowGroup: string;
  readonly windowLabels: Record<InsightsWindow, string>;
  readonly filterRecorderLabel: string;
  readonly filterPlatformLabel: string;
  readonly filterTemplateLabel: string;
  readonly filterAll: string;
  readonly resetFilters: string;
  readonly platformLabels: Record<InsightsPlatformBucket, string>;
  readonly templateLabels: Record<InsightsTemplateBucket, string>;
  readonly copyDigest: string;
  readonly copiedDigest: string;
  readonly copiedDigestStatus: string;
  readonly copyDigestFailed: string;
  readonly askVy: string;
  readonly vyOpenedStatus: string;
  readonly vyNoDataNote: string;
  readonly partialErrorBanner: (sources: string) => string;
  readonly retryFailed: string;
  readonly sourceNames: Record<'meetings' | 'actions' | 'decisions' | 'tracker' | 'load', string>;
  readonly truncationNotice: (reasons: string) => string;
  readonly truncationMeetings: (limit: number) => string;
  readonly truncationActions: (limit: number) => string;
  readonly truncationDecisions: (limit: number) => string;
  readonly truncationTracker: string;
  readonly truncationLoadSeries: string;
  readonly truncationLoadRead: string;
  readonly emptyTitle: string;
  readonly emptyHint: string;
  readonly emptyFilteredTitle: string;
  readonly emptyFilteredHint: string;
  readonly kpiCadenceTitle: string;
  readonly kpiCadenceDetail: (avgPerWeek: string, totalDuration: string, avgDuration: string) => string;
  readonly kpiCoverageTitle: string;
  readonly kpiCoverageDetail: (recorded: number, transcribed: number, total: number) => string;
  readonly kpiActionsTitle: string;
  readonly kpiActionsDetail: (overdue: number, unassigned: number) => string;
  readonly kpiLinkageTitle: string;
  readonly kpiLinkageDetail: (linked: number, total: number) => string;
  readonly kpiDecisionsTitle: string;
  readonly kpiDecisionsDetail: (meetingsWithDecisions: number) => string;
  readonly kpiRisksTitle: string;
  readonly kpiRisksDetail: (errors: number, processing: number, missingTranscript: number) => string;
  readonly leaderboardTitle: string;
  readonly leaderboardDesc: string;
  readonly leaderboardEmpty: string;
  readonly colMember: string;
  readonly colMeetings: string;
  readonly colDuration: string;
  readonly colTranscriptPct: string;
  readonly colLinkagePct: string;
  readonly colOpenActions: string;
  readonly colDecisions: string;
  readonly overdueInline: (count: number) => string;
  readonly breakdownTitle: string;
  readonly breakdownDesc: string;
  readonly breakdownPlatforms: string;
  readonly breakdownTemplates: string;
  readonly breakdownEmpty: string;
  readonly riskMeetingsTitle: string;
  readonly riskMeetingsDesc: string;
  readonly riskMeetingsEmpty: string;
  readonly riskBadgeError: string;
  readonly riskBadgeProcessing: string;
  readonly riskBadgeMissingTranscript: string;
  readonly riskBadgeOpenActions: (count: number) => string;
  readonly riskBadgeOverdue: (count: number) => string;
  readonly unlinkedCustomerNote: (count: number) => string;
  readonly trackerTitle: string;
  readonly trackerDesc: (from: string, to: string, meetings: number) => string;
  readonly trackerNoneTracked: string;
  readonly trackerEmpty: string;
  readonly trackerHitCount: (count: number) => string;
  readonly trackerMoreMeetings: (count: number) => string;
  readonly trimTitle: string;
  readonly trimDesc: (from: string, to: string, meetings: number, personDuration: string) => string;
  readonly trimEmpty: string;
  readonly trimSeriesBadge: (count: number, averageDuration: string) => string;
  readonly trimSignalText: (series: InsightsTrimSeries, signal: LoadSignal) => string;
  readonly unknownMember: string;
  readonly untitledMeeting: string;
  readonly durationMinutes: (minutes: number) => string;
  readonly durationHours: (hours: number) => string;
  readonly durationHoursMinutes: (hours: number, minutes: number) => string;
  readonly digestHeading: string;
  readonly digestScope: (windowLabel: string, recorder: string, platform: string, template: string) => string;
  readonly digestUnavailableSources: (sources: string) => string;
  readonly digestSourceUnavailableValue: string;
  readonly digestKpiSection: string;
  readonly digestRisksSection: string;
  readonly digestLeaderboardSection: string;
  readonly digestTrackerSection: string;
  readonly digestTrimSection: string;
}

const TEAM_INSIGHTS_COPY: Record<InsightsLocale, TeamInsightsCopy> = {
  vi: {
    entryButton: 'Thống kê đội ngũ',
    pageTitle: 'Thống kê cuộc họp & xu hướng đội ngũ',
    pageSubtitle: 'Tổng hợp nhịp họp, độ phủ biên bản, tiến độ việc sau họp, liên kết CRM/Dự án và tín hiệu tối ưu lịch họp từ các cuộc họp bạn có quyền xem.',
    backToMeetings: 'Quay lại cuộc họp',
    openKnowledgeLink: 'Trung tâm tri thức',
    openReelLink: 'Tuyển tập nổi bật',
    viewerDeniedTitle: 'Không có quyền xem thống kê cuộc họp đội ngũ',
    viewerDeniedDesc: 'Tài khoản chỉ xem không thể truy cập bảng tổng hợp và xu hướng cuộc họp của đội ngũ.',
    filterWindowGroup: 'Khoảng thời gian thống kê',
    windowLabels: {
      '7d': '7 ngày qua',
      '30d': '30 ngày qua',
      '90d': '90 ngày qua',
      all: 'Tất cả',
    },
    filterRecorderLabel: 'Người ghi họp',
    filterPlatformLabel: 'Nền tảng',
    filterTemplateLabel: 'Mẫu biên bản',
    filterAll: 'Tất cả',
    resetFilters: 'Xóa bộ lọc',
    platformLabels: {
      meet: 'Google Meet',
      zoom: 'Zoom',
      teams: 'Microsoft Teams',
      in_app: 'Ghi trong Ludy / Tải lên',
    },
    templateLabels: {
      general: 'Tóm tắt chung',
      briefing: 'Giao ban định kỳ',
      customer: 'Họp khách hàng',
      supplier: 'Họp nhà cung cấp',
      one_on_one: 'Họp 1-1',
      custom: 'Mẫu tùy chỉnh',
    },
    copyDigest: 'Sao chép báo cáo tuần',
    copiedDigest: 'Đã sao chép',
    copiedDigestStatus: 'Đã sao chép báo cáo điều hành dạng văn bản thuần (không cần AI).',
    copyDigestFailed: 'Không thể sao chép báo cáo điều hành.',
    askVy: 'Nhờ Vy phân tích xu hướng',
    vyOpenedStatus: 'Đã mở khung chat Vy với số liệu tổng hợp (chỉ gồm siêu dữ liệu đã công bố).',
    vyNoDataNote: 'Chưa có cuộc họp nào trong bộ lọc hiện tại để gửi Vy phân tích.',
    partialErrorBanner: (sources) => `Không thể tải dữ liệu từ: ${sources}. Dữ liệu cũ của nguồn lỗi đã được xóa.`,
    retryFailed: 'Thử tải lại',
    sourceNames: {
      meetings: 'Danh sách cuộc họp',
      actions: 'Việc sau họp đang mở',
      decisions: 'Sổ quyết định',
      tracker: 'Từ khóa theo dõi tuần',
      load: 'Tín hiệu lịch họp định kỳ',
    },
    truncationNotice: (reasons) => `Số liệu đang tính trên lát cắt giới hạn (${reasons}). Hãy thu hẹp bộ lọc khi cần đối chiếu chi tiết.`,
    truncationMeetings: (limit) => `tối đa ${limit} cuộc họp gần nhất`,
    truncationActions: (limit) => `${limit} việc đang mở gần nhất`,
    truncationDecisions: (limit) => `${limit} quyết định gần nhất`,
    truncationTracker: 'từ khóa tuần đã chạm giới hạn cuộc họp quét',
    truncationLoadSeries: 'danh sách chuỗi họp định kỳ đã cắt gọn',
    truncationLoadRead: 'tổng thời lượng tuần chạm giới hạn đọc',
    emptyTitle: 'Chưa có cuộc họp nào để thống kê',
    emptyHint: 'Hãy ghi âm hoặc tải lên cuộc họp đầu tiên để theo dõi nhịp họp, độ phủ biên bản và tiến độ thực thi của đội ngũ.',
    emptyFilteredTitle: 'Không có cuộc họp nào khớp bộ lọc hiện tại',
    emptyFilteredHint: 'Thử mở rộng khoảng thời gian hoặc xóa bớt bộ lọc người ghi họp, nền tảng, mẫu biên bản.',
    kpiCadenceTitle: 'Nhịp họp & thời lượng',
    kpiCadenceDetail: (avgPerWeek, totalDuration, avgDuration) =>
      `${avgPerWeek} cuộc họp/tuần, tổng ${totalDuration}, trung bình ${avgDuration}/cuộc`,
    kpiCoverageTitle: 'Độ phủ ghi âm & bản gỡ băng',
    kpiCoverageDetail: (recorded, transcribed, total) =>
      `${recorded}/${total} có bản ghi, ${transcribed}/${total} đã có bản gỡ băng`,
    kpiActionsTitle: 'Việc sau họp đang mở',
    kpiActionsDetail: (overdue, unassigned) => `${overdue} quá hạn, ${unassigned} chưa gán nhiệm vụ`,
    kpiLinkageTitle: 'Tỷ lệ gắn CRM / Dự án',
    kpiLinkageDetail: (linked, total) => `${linked}/${total} cuộc họp đã gắn khách hàng, cơ hội hoặc dự án`,
    kpiDecisionsTitle: 'Quyết định đã chốt',
    kpiDecisionsDetail: (meetingsWithDecisions) => `Ghi nhận từ ${meetingsWithDecisions} cuộc họp đã công bố biên bản`,
    kpiRisksTitle: 'Tín hiệu cần theo sát',
    kpiRisksDetail: (errors, processing, missingTranscript) =>
      `${errors} lỗi xử lý, ${processing} đang xử lý, ${missingTranscript} chưa gỡ băng`,
    leaderboardTitle: 'Bảng đồng hành & ghi nhận theo thành viên',
    leaderboardDesc: 'Số liệu khách quan giúp đội ngũ chuẩn hóa thói quen ghi biên bản, gắn bối cảnh CRM/Dự án và theo sát đầu việc sau họp.',
    leaderboardEmpty: 'Chưa có dữ liệu thành viên trong bộ lọc hiện tại.',
    colMember: 'Thành viên ghi họp',
    colMeetings: 'Số cuộc họp',
    colDuration: 'Tổng thời lượng',
    colTranscriptPct: 'Có bản gỡ băng',
    colLinkagePct: 'Gắn CRM / Dự án',
    colOpenActions: 'Việc đang mở',
    colDecisions: 'Quyết định',
    overdueInline: (count) => `${count} quá hạn`,
    breakdownTitle: 'Phân bổ nền tảng & mẫu biên bản',
    breakdownDesc: 'Giúp nhìn nhanh đội ngũ đang họp qua kênh nào và dùng mẫu biên bản nào nhiều nhất.',
    breakdownPlatforms: 'Theo nền tảng',
    breakdownTemplates: 'Theo mẫu biên bản',
    breakdownEmpty: 'Chưa có dữ liệu phân bổ.',
    riskMeetingsTitle: 'Cuộc họp cần ưu tiên theo sát',
    riskMeetingsDesc: 'Ưu tiên các cuộc họp gặp lỗi xử lý, đang chạy dở, thiếu bản gỡ băng hoặc có nhiều việc mở / quá hạn.',
    riskMeetingsEmpty: 'Không có cuộc họp nào gặp rủi ro xử lý hay tồn đọng việc quá hạn trong khoảng này.',
    riskBadgeError: 'Lỗi xử lý',
    riskBadgeProcessing: 'Đang xử lý',
    riskBadgeMissingTranscript: 'Chưa gỡ băng',
    riskBadgeOpenActions: (count) => `${count} việc mở`,
    riskBadgeOverdue: (count) => `${count} quá hạn`,
    unlinkedCustomerNote: (count) => `Lưu ý: có ${count} cuộc họp mẫu Khách hàng chưa gắn hồ sơ CRM hoặc Dự án.`,
    trackerTitle: 'Từ khóa nổi bật trong tuần',
    trackerDesc: (from, to, meetings) => `Tuần ${from} đến ${to}, quét ${meetings} cuộc họp bạn có quyền đọc.`,
    trackerNoneTracked: 'Tổ chức chưa thiết lập từ khóa theo dõi. Quản trị viên có thể thêm trong mục Cuộc họp.',
    trackerEmpty: 'Chưa có từ khóa theo dõi nào xuất hiện trong tuần này.',
    trackerHitCount: (count) => `${count} lần`,
    trackerMoreMeetings: (count) => `+${count} cuộc họp khác`,
    trimTitle: 'Gợi ý tinh gọn chuỗi họp định kỳ',
    trimDesc: (from, to, meetings, personDuration) =>
      `Tuần ${from} đến ${to}: ${meetings} cuộc họp, tổng ${personDuration} thời lượng nhân sự (chỉ hiển thị cho Chủ sở hữu / Quản trị viên).`,
    trimEmpty: 'Chưa có chuỗi họp định kỳ nào có tín hiệu cần rút gọn.',
    trimSeriesBadge: (count, averageDuration) => `${count} buổi, TB ${averageDuration}`,
    trimSignalText: (series, signal) => {
      switch (signal) {
        case 'few_people':
          return `Ít người tham dự: ${series.soloMeetings}/${series.meetings} buổi chỉ có người ghi họp.`;
        case 'no_minutes':
          return `Thiếu biên bản công bố: chỉ ${series.withMinutes}/${series.meetings} buổi có biên bản.`;
        case 'items_piling':
          return `Việc mở tích tụ: ${series.openItems[0] ?? 0} việc mở ở buổi gần nhất (buổi trước: ${series.openItems[1] ?? 0}).`;
      }
    },
    unknownMember: 'Thành viên trong tổ chức',
    untitledMeeting: 'Cuộc họp chưa đặt tên',
    durationMinutes: (minutes) => `${minutes} phút`,
    durationHours: (hours) => `${hours} giờ`,
    durationHoursMinutes: (hours, minutes) => `${hours} giờ ${minutes} phút`,
    digestHeading: 'BÁO CÁO ĐIỀU HÀNH CUỘC HỌP ĐỘI NGŨ',
    digestScope: (windowLabel, recorder, platform, template) =>
      `Phạm vi: ${windowLabel} | Người ghi: ${recorder} | Nền tảng: ${platform} | Mẫu: ${template}`,
    digestUnavailableSources: (sources) =>
      `Lưu ý: Một số nguồn dữ liệu tạm thời không tải được (${sources}); các chỉ số liên quan được đánh dấu chưa khả dụng.`,
    digestSourceUnavailableValue: 'Chưa khả dụng (nguồn tải lỗi)',
    digestKpiSection: '1. Chỉ số tổng quan',
    digestRisksSection: '2. Rủi ro & đầu việc cần theo sát',
    digestLeaderboardSection: '3. Tổng hợp theo thành viên ghi họp',
    digestTrackerSection: '4. Từ khóa nổi bật trong tuần',
    digestTrimSection: '5. Chuỗi họp định kỳ cần xem xét tinh gọn',
  },
  en: {
    entryButton: 'Team insights',
    pageTitle: 'Team Meeting Intelligence & Coaching Trends',
    pageSubtitle: 'Track meeting cadence, recording and transcript coverage, open action pressure, CRM/Project linkage, and recurring trim signals across meetings you can read.',
    backToMeetings: 'Back to meetings',
    openKnowledgeLink: 'Knowledge workbench',
    openReelLink: 'Highlight reels',
    viewerDeniedTitle: 'Team insights access restricted',
    viewerDeniedDesc: 'Viewer accounts cannot view team meeting intelligence or coaching trends.',
    filterWindowGroup: 'Reporting window',
    windowLabels: {
      '7d': 'Last 7 days',
      '30d': 'Last 30 days',
      '90d': 'Last 90 days',
      all: 'All time',
    },
    filterRecorderLabel: 'Recorder',
    filterPlatformLabel: 'Platform',
    filterTemplateLabel: 'Template',
    filterAll: 'All',
    resetFilters: 'Reset filters',
    platformLabels: {
      meet: 'Google Meet',
      zoom: 'Zoom',
      teams: 'Microsoft Teams',
      in_app: 'In-app / Uploaded',
    },
    templateLabels: {
      general: 'General summary',
      briefing: 'Team briefing',
      customer: 'Customer call',
      supplier: 'Supplier review',
      one_on_one: '1-on-1',
      custom: 'Custom template',
    },
    copyDigest: 'Copy weekly digest',
    copiedDigest: 'Copied',
    copiedDigestStatus: 'Copied plain-text executive digest (works with AI off).',
    copyDigestFailed: 'Could not copy executive digest.',
    askVy: 'Ask Vy to synthesize trends',
    vyOpenedStatus: 'Opened Vy drawer with aggregated metadata-only metrics.',
    vyNoDataNote: 'No meetings in the current filter slice to send to Vy.',
    partialErrorBanner: (sources) => `Could not load: ${sources}. Stale data for failed sources was cleared.`,
    retryFailed: 'Retry failed',
    sourceNames: {
      meetings: 'Meetings list',
      actions: 'Open action items',
      decisions: 'Decision register',
      tracker: 'Weekly keyword trackers',
      load: 'Recurring trim signals',
    },
    truncationNotice: (reasons) => `Metrics reflect bounded fetch caps (${reasons}). Narrow filters for deeper inspection.`,
    truncationMeetings: (limit) => `latest ${limit} meetings`,
    truncationActions: (limit) => `latest ${limit} open actions`,
    truncationDecisions: (limit) => `latest ${limit} decisions`,
    truncationTracker: 'weekly tracker scan cap reached',
    truncationLoadSeries: 'recurring series list capped',
    truncationLoadRead: 'weekly load read cap reached',
    emptyTitle: 'No meetings yet to analyze',
    emptyHint: 'Record or upload your first meeting to track cadence, transcript coverage, and team follow-through.',
    emptyFilteredTitle: 'No meetings match the active filters',
    emptyFilteredHint: 'Expand the reporting window or clear recorder, platform, or template filters.',
    kpiCadenceTitle: 'Cadence & total hours',
    kpiCadenceDetail: (avgPerWeek, totalDuration, avgDuration) =>
      `${avgPerWeek} meetings/week, total ${totalDuration}, avg ${avgDuration}/meeting`,
    kpiCoverageTitle: 'Recording & transcript coverage',
    kpiCoverageDetail: (recorded, transcribed, total) =>
      `${recorded}/${total} recorded, ${transcribed}/${total} transcribed`,
    kpiActionsTitle: 'Open actions pressure',
    kpiActionsDetail: (overdue, unassigned) => `${overdue} overdue, ${unassigned} unassigned`,
    kpiLinkageTitle: 'CRM / Project linkage',
    kpiLinkageDetail: (linked, total) => `${linked}/${total} meetings linked to a customer, deal, or project`,
    kpiDecisionsTitle: 'Decisions logged',
    kpiDecisionsDetail: (meetingsWithDecisions) => `Captured across ${meetingsWithDecisions} published meetings`,
    kpiRisksTitle: 'Follow-up & pipeline risks',
    kpiRisksDetail: (errors, processing, missingTranscript) =>
      `${errors} failed, ${processing} processing, ${missingTranscript} missing transcript`,
    leaderboardTitle: 'Constructive member coaching leaderboard',
    leaderboardDesc: 'Objective operational metrics to improve minutes hygiene, CRM/Project linkage, and post-meeting follow-through.',
    leaderboardEmpty: 'No recorder activity in the active filter window.',
    colMember: 'Recorder',
    colMeetings: 'Meetings',
    colDuration: 'Total time',
    colTranscriptPct: 'Transcript %',
    colLinkagePct: 'CRM / Project %',
    colOpenActions: 'Open actions',
    colDecisions: 'Decisions',
    overdueInline: (count) => `${count} overdue`,
    breakdownTitle: 'Platform & template mix',
    breakdownDesc: 'See where the team meets and which minutes templates are used most.',
    breakdownPlatforms: 'By platform',
    breakdownTemplates: 'By minutes template',
    breakdownEmpty: 'No distribution data yet.',
    riskMeetingsTitle: 'Meetings needing follow-up',
    riskMeetingsDesc: 'Highlights failed or processing runs, recordings missing transcripts, and meetings with overdue or open actions.',
    riskMeetingsEmpty: 'No processing risks or overdue follow-ups in this slice.',
    riskBadgeError: 'Error',
    riskBadgeProcessing: 'Processing',
    riskBadgeMissingTranscript: 'No transcript',
    riskBadgeOpenActions: (count) => `${count} open`,
    riskBadgeOverdue: (count) => `${count} overdue`,
    unlinkedCustomerNote: (count) => `Note: ${count} customer-template meeting(s) have no CRM or Project link yet.`,
    trackerTitle: 'Weekly keyword tracker signals',
    trackerDesc: (from, to, meetings) => `Week ${from} to ${to}, scanned ${meetings} readable meetings.`,
    trackerNoneTracked: 'No tracked keywords configured yet. Owners or admins can add terms in Meetings.',
    trackerEmpty: 'No tracked keywords appeared in this week.',
    trackerHitCount: (count) => `${count} hits`,
    trackerMoreMeetings: (count) => `+${count} more meetings`,
    trimTitle: 'Recurring series trim signals',
    trimDesc: (from, to, meetings, personDuration) =>
      `Week ${from} to ${to}: ${meetings} meetings, ${personDuration} person-time (Owner/Admin only).`,
    trimEmpty: 'No recurring series currently show trim signals.',
    trimSeriesBadge: (count, averageDuration) => `${count} runs, avg ${averageDuration}`,
    trimSignalText: (series, signal) => {
      switch (signal) {
        case 'few_people':
          return `Low attendance: ${series.soloMeetings}/${series.meetings} runs had only the recorder.`;
        case 'no_minutes':
          return `Low minutes rate: only ${series.withMinutes}/${series.meetings} runs have published minutes.`;
        case 'items_piling':
          return `Open items piling up: ${series.openItems[0] ?? 0} open in latest run (previous: ${series.openItems[1] ?? 0}).`;
      }
    },
    unknownMember: 'Workspace member',
    untitledMeeting: 'Untitled meeting',
    durationMinutes: (minutes) => `${minutes}m`,
    durationHours: (hours) => `${hours}h`,
    durationHoursMinutes: (hours, minutes) => `${hours}h ${minutes}m`,
    digestHeading: 'WEEKLY TEAM MEETING EXECUTIVE DIGEST',
    digestScope: (windowLabel, recorder, platform, template) =>
      `Scope: ${windowLabel} | Recorder: ${recorder} | Platform: ${platform} | Template: ${template}`,
    digestUnavailableSources: (sources) =>
      `Note: Some data sources failed to load (${sources}); affected metrics are marked unavailable.`,
    digestSourceUnavailableValue: 'Unavailable (source failed to load)',
    digestKpiSection: '1. Key metrics',
    digestRisksSection: '2. Risks & follow-up signals',
    digestLeaderboardSection: '3. Recorder leaderboard',
    digestTrackerSection: '4. Weekly keyword tracker signals',
    digestTrimSection: '5. Recurring series trim signals',
  },
};

export function resolveInsightsLocale(rawLocale: string | null | undefined): InsightsLocale {
  return typeof rawLocale === 'string' && EN_LOCALE_RE.test(rawLocale.trim()) ? 'en' : 'vi';
}

export function getTeamInsightsCopy(locale: InsightsLocale): TeamInsightsCopy {
  return TEAM_INSIGHTS_COPY[locale];
}

function safeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function normalizeUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function sanitizeInsightsText(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(LINE_BREAK_RE, ' ')
    .replace(UNSAFE_UNICODE_RE, '')
    .normalize('NFC')
    .replace(RAW_UUID_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim();
  return scrubIds(cleaned);
}

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let out = '';
  for (const cp of text) {
    if (out.length + cp.length > maxLen) break;
    out += cp;
  }
  return out;
}

function isInsightsWindow(value: unknown): value is InsightsWindow {
  return typeof value === 'string' && (INSIGHTS_WINDOWS as readonly string[]).includes(value);
}

function isPlatformBucket(value: unknown): value is InsightsPlatformBucket {
  return (
    typeof value === 'string' &&
    value !== 'all' &&
    (INSIGHTS_PLATFORM_FILTERS as readonly string[]).includes(value)
  );
}

function isTemplateBucket(value: unknown): value is InsightsTemplateBucket {
  return (
    typeof value === 'string' &&
    value !== 'all' &&
    (INSIGHTS_TEMPLATE_FILTERS as readonly string[]).includes(value)
  );
}

/** Strictly parses URL search parameters for `/$slug/meetings/insights`, dropping unknown or malformed values. */
export function parseMeetingInsightsSearch(
  raw: Record<string, unknown> | null | undefined,
): MeetingInsightsSearch {
  if (!raw || typeof raw !== 'object') return {};
  const result: MeetingInsightsSearch = {};
  if (isInsightsWindow(raw.window)) {
    result.window = raw.window;
  }
  const recorder = normalizeUuid(raw.recorder);
  if (recorder !== null) {
    result.recorder = recorder;
  }
  if (isPlatformBucket(raw.platform)) {
    result.platform = raw.platform;
  }
  if (isTemplateBucket(raw.template)) {
    result.template = raw.template;
  }
  return result;
}

export function toFilterState(search: MeetingInsightsSearch | undefined): InsightsFilterState {
  return {
    window: search?.window ?? DEFAULT_INSIGHTS_WINDOW,
    recorder: search?.recorder ?? '',
    platform: search?.platform ?? 'all',
    template: search?.template ?? 'all',
  };
}

export function toInsightsSearch(filters: InsightsFilterState): MeetingInsightsSearch {
  return parseMeetingInsightsSearch({
    window: filters.window === DEFAULT_INSIGHTS_WINDOW ? undefined : filters.window,
    recorder: filters.recorder || undefined,
    platform: filters.platform === 'all' ? undefined : filters.platform,
    template: filters.template === 'all' ? undefined : filters.template,
  });
}

/** Converts an ISO timestamp or epoch ms to a Vietnam UTC+7 calendar day (`YYYY-MM-DD`). */
export function toVietnamDay(input: string | number | null | undefined): string | null {
  let ms: number;
  if (typeof input === 'number') {
    ms = input;
  } else if (typeof input === 'string' && input.trim() !== '') {
    const trimmed = input.trim();
    if (DAY_RE.test(trimmed)) return trimmed;
    ms = Date.parse(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10);
}

function shiftCalendarDay(day: string, deltaDays: number): string {
  const parts = day.split('-').map(Number);
  const year = parts[0] ?? 1970;
  const month = parts[1] ?? 1;
  const date = parts[2] ?? 1;
  return new Date(Date.UTC(year, month - 1, date + deltaDays)).toISOString().slice(0, 10);
}

function diffCalendarDays(startDay: string, endDay: string): number {
  const startMs = Date.parse(`${startDay}T00:00:00Z`);
  const endMs = Date.parse(`${endDay}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return 0;
  return Math.floor((endMs - startMs) / DAY_MS);
}

/** Computes the inclusive Vietnam UTC+7 start day for a reporting window (`null` for `all`). */
export function windowStartDay(window: InsightsWindow, nowMs: number = Date.now()): string | null {
  const today = toVietnamDay(nowMs);
  if (today === null || window === 'all') return null;
  if (window === '7d') return shiftCalendarDay(today, -6);
  if (window === '30d') return shiftCalendarDay(today, -29);
  return shiftCalendarDay(today, -89);
}

function platformBucketOf(platform: MeetingPlatform | null | undefined): InsightsPlatformBucket {
  if (platform === 'meet' || platform === 'zoom' || platform === 'teams') return platform;
  return 'in_app';
}

function templateBucketOf(template: MeetingSummaryTemplate | null | undefined): InsightsTemplateBucket {
  if (isTemplateBucket(template)) return template;
  return 'general';
}

function meetingHeldAt(meeting: Pick<MeetingListItem, 'startedAt' | 'createdAt'>): string {
  if (typeof meeting.startedAt === 'string' && meeting.startedAt.trim() !== '') {
    return meeting.startedAt;
  }
  return typeof meeting.createdAt === 'string' ? meeting.createdAt : '';
}

/** Filters loaded meetings by Vietnam UTC+7 window, recorder, platform, and minutes template. */
export function filterInsightsMeetings(
  meetings: readonly MeetingListItem[],
  filters: InsightsFilterState,
  nowMs: number = Date.now(),
): MeetingListItem[] {
  if (!Array.isArray(meetings)) return [];
  const startDay = windowStartDay(filters.window, nowMs);
  const wantedRecorder = filters.recorder.trim().toLowerCase();

  return meetings.filter((meeting) => {
    if (!meeting || typeof meeting !== 'object') return false;
    if (startDay !== null) {
      const day = toVietnamDay(meetingHeldAt(meeting));
      if (day === null || day < startDay) return false;
    }
    if (wantedRecorder !== '') {
      const rec = typeof meeting.recorderUserId === 'string' ? meeting.recorderUserId.trim().toLowerCase() : '';
      if (rec !== wantedRecorder) return false;
    }
    if (filters.platform !== 'all' && platformBucketOf(meeting.platform) !== filters.platform) {
      return false;
    }
    if (filters.template !== 'all' && templateBucketOf(meeting.summaryTemplate) !== filters.template) {
      return false;
    }
    return true;
  });
}

/** Collects unique recorder options from loaded meetings using resolved display names (never raw UUIDs). */
export function collectRecorderOptions(
  meetings: readonly MeetingListItem[],
  resolveMemberName: (userId: string) => string,
  unknownLabel: string,
): RecorderOption[] {
  if (!Array.isArray(meetings)) return [];
  const byId = new Map<string, string>();
  for (const meeting of meetings) {
    if (!meeting || typeof meeting !== 'object') continue;
    const id = normalizeUuid(meeting.recorderUserId);
    if (id === null || byId.has(id)) continue;
    const label = sanitizeInsightsText(resolveMemberName(id)) || unknownLabel;
    byId.set(id, label);
  }
  return [...byId.entries()]
    .map(([userId, label]) => ({ userId, label }))
    .sort((a, b) => a.label.localeCompare(b.label, 'vi') || a.userId.localeCompare(b.userId));
}

function pctOf(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.min(100, Math.round((part / total) * 100));
}

export function formatDurationLabel(minutes: number, copy: TeamInsightsCopy): string {
  const safe = safeNonNegativeInt(minutes);
  const hours = Math.floor(safe / 60);
  const rest = safe % 60;
  if (hours === 0) return copy.durationMinutes(rest);
  if (rest === 0) return copy.durationHours(hours);
  return copy.durationHoursMinutes(hours, rest);
}

function normalizeTrackerSignals(trackerWeek: TrackerWeek | null | undefined): InsightsTrackerSignals | null {
  if (!trackerWeek || typeof trackerWeek !== 'object') return null;
  const terms: InsightsTrackerTerm[] = [];
  if (Array.isArray(trackerWeek.terms)) {
    for (const entry of trackerWeek.terms) {
      if (!entry || typeof entry !== 'object') continue;
      const term = sanitizeInsightsText(entry.term);
      if (term === '') continue;
      const meetings: Array<{ meetingId: string; title: string; count: number }> = [];
      if (Array.isArray(entry.meetings)) {
        for (const m of entry.meetings) {
          if (!m || typeof m !== 'object') continue;
          const meetingId = normalizeUuid(m.meetingId);
          if (meetingId === null) continue;
          meetings.push({
            meetingId,
            title: sanitizeInsightsText(m.title),
            count: safeNonNegativeInt(m.count),
          });
        }
      }
      terms.push({
        id: typeof entry.id === 'string' ? entry.id : term,
        term,
        count: safeNonNegativeInt(entry.count),
        meetings,
        moreMeetings: safeNonNegativeInt(entry.moreMeetings),
      });
    }
  }
  return {
    weekStart: sanitizeInsightsText(trackerWeek.weekStart),
    weekEnd: sanitizeInsightsText(trackerWeek.weekEnd),
    tracked: safeNonNegativeInt(trackerWeek.tracked),
    meetings: safeNonNegativeInt(trackerWeek.meetings),
    cut: trackerWeek.cut === true,
    terms,
  };
}

function normalizeTrimSignals(loadWeek: LoadWeek | null | undefined): InsightsTrimSignals | null {
  if (!loadWeek || typeof loadWeek !== 'object') return null;
  const series: InsightsTrimSeries[] = [];
  if (Array.isArray(loadWeek.series)) {
    for (const entry of loadWeek.series as readonly LoadSeries[]) {
      if (!entry || typeof entry !== 'object') continue;
      const seriesId = normalizeUuid(entry.seriesId);
      const latestMeetingId = normalizeUuid(entry.latestMeetingId);
      if (seriesId === null || latestMeetingId === null) continue;
      const validSignals = Array.isArray(entry.signals)
        ? entry.signals.filter(
            (sig): sig is LoadSignal =>
              sig === 'few_people' || sig === 'no_minutes' || sig === 'items_piling',
          )
        : [];
      if (validSignals.length === 0) continue;
      series.push({
        seriesId,
        latestMeetingId,
        title: sanitizeInsightsText(entry.title),
        meetings: safeNonNegativeInt(entry.meetings),
        averageMinutes: safeNonNegativeInt(entry.averageMinutes),
        soloMeetings: safeNonNegativeInt(entry.soloMeetings),
        withMinutes: safeNonNegativeInt(entry.withMinutes),
        openItems: Array.isArray(entry.openItems) ? entry.openItems.map(safeNonNegativeInt) : [0, 0],
        signals: validSignals,
      });
    }
  }
  return {
    weekStart: sanitizeInsightsText(loadWeek.weekStart),
    weekEnd: sanitizeInsightsText(loadWeek.weekEnd),
    meetings: safeNonNegativeInt(loadWeek.meetings),
    personMinutes: safeNonNegativeInt(loadWeek.personMinutes),
    series,
    seriesCut: loadWeek.seriesCut === true,
    readCut: loadWeek.readCut === true,
  };
}

/** Computes all deterministic team meeting KPIs, risks, breakdowns, leaderboard, and weekly signals. */
export function computeTeamInsights(input: {
  allMeetings: readonly MeetingListItem[] | null | undefined;
  filters: InsightsFilterState;
  openActions: OpenActionItemsResponse | null | undefined;
  decisions: DecisionRegister | null | undefined;
  trackerWeek: TrackerWeek | null | undefined;
  loadWeek: LoadWeek | null | undefined;
  resolveMemberName: (userId: string) => string;
  unknownMemberLabel: string;
  untitledMeetingLabel: string;
  nowMs?: number | undefined;
}): TeamInsightsSnapshot {
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const todayDay = toVietnamDay(nowMs) ?? '1970-01-01';
  const startDay = windowStartDay(input.filters.window, nowMs);
  const allMeetings = Array.isArray(input.allMeetings) ? input.allMeetings : [];
  const filtered = filterInsightsMeetings(allMeetings, input.filters, nowMs);

  const meetingById = new Map<string, MeetingListItem>();
  for (const m of filtered) {
    const id = normalizeUuid(m.id);
    if (id !== null) meetingById.set(id, m);
  }

  // Scope bounded open action rows to filtered meetings.
  const openActionsByMeeting = new Map<string, number>();
  const overdueByMeeting = new Map<string, number>();
  let scopedOpenRowsCount = 0;
  let scopedOverdueCount = 0;
  let unassignedActionsCount = 0;

  if (Array.isArray(input.openActions?.rows)) {
    for (const row of input.openActions.rows) {
      if (!row || typeof row !== 'object') continue;
      const mid = normalizeUuid(row.meetingId);
      if (mid === null || !meetingById.has(mid)) continue;
      scopedOpenRowsCount += 1;
      openActionsByMeeting.set(mid, (openActionsByMeeting.get(mid) ?? 0) + 1);
      if (row.overdue === true) {
        scopedOverdueCount += 1;
        overdueByMeeting.set(mid, (overdueByMeeting.get(mid) ?? 0) + 1);
      }
      if (row.assigned !== true) {
        unassignedActionsCount += 1;
      }
    }
  }

  // Scope bounded published decision rows to filtered meetings (deduped by meetingId + position).
  const decisionsByMeeting = new Map<string, number>();
  const seenDecisionKeys = new Set<string>();
  let decisionsCount = 0;

  if (Array.isArray(input.decisions?.rows)) {
    for (const row of input.decisions.rows) {
      if (!row || typeof row !== 'object') continue;
      const mid = normalizeUuid(row.meetingId);
      if (mid === null || !meetingById.has(mid)) continue;
      const pos = safeNonNegativeInt(row.position);
      const key = `${mid}:${pos}`;
      if (seenDecisionKeys.has(key)) continue;
      seenDecisionKeys.add(key);
      decisionsCount += 1;
      decisionsByMeeting.set(mid, (decisionsByMeeting.get(mid) ?? 0) + 1);
    }
  }

  // Aggregate KPIs, breakdowns, risks, and per-recorder stats in one pass over filtered meetings.
  let totalSeconds = 0;
  let timedMeetingCount = 0;
  let recordingCoverageCount = 0;
  let transcriptCoverageCount = 0;
  let linkedCount = 0;
  let meetingOpenActionsSum = 0;
  let processingCount = 0;
  let errorCount = 0;
  let missingTranscriptCount = 0;
  let followUpRiskCount = 0;
  let unlinkedCustomerCount = 0;
  let earliestDay: string | null = null;
  let latestDay: string | null = null;

  const platformCounts = new Map<InsightsPlatformBucket, number>();
  const templateCounts = new Map<InsightsTemplateBucket, number>();

  const recorderStats = new Map<
    string,
    {
      meetingsCount: number;
      totalSeconds: number;
      transcriptCount: number;
      linkedCount: number;
      openActionsCount: number;
      overdueActionsCount: number;
      decisionsCount: number;
    }
  >();

  const riskCandidates: Array<{ meeting: InsightsRiskMeeting; severity: number; heldMs: number }> = [];

  for (const m of filtered) {
    const mid = normalizeUuid(m.id);
    const heldAt = meetingHeldAt(m);
    const day = toVietnamDay(heldAt);
    if (day !== null) {
      if (earliestDay === null || day < earliestDay) earliestDay = day;
      if (latestDay === null || day > latestDay) latestDay = day;
    }

    const sec = safeNonNegativeInt(m.lengthSeconds);
    if (sec > 0) {
      totalSeconds += sec;
      timedMeetingCount += 1;
    }

    const hasRecording = m.hasAudio === true || m.hasVideo === true;
    const hasTranscript = m.hasTranscript === true;
    const isLinked = Array.isArray(m.links) && m.links.length > 0;
    const openFromList = safeNonNegativeInt(m.openActionCount);
    const openFromRows = mid ? (openActionsByMeeting.get(mid) ?? 0) : 0;
    const effectiveOpen = Math.max(openFromList, openFromRows);
    const effectiveOverdue = mid ? (overdueByMeeting.get(mid) ?? 0) : 0;
    const effectiveDecisions = mid ? (decisionsByMeeting.get(mid) ?? 0) : 0;

    if (hasRecording) recordingCoverageCount += 1;
    if (hasTranscript) transcriptCoverageCount += 1;
    if (isLinked) linkedCount += 1;
    meetingOpenActionsSum += effectiveOpen;

    const platformKey = platformBucketOf(m.platform);
    platformCounts.set(platformKey, (platformCounts.get(platformKey) ?? 0) + 1);
    const templateKey = templateBucketOf(m.summaryTemplate);
    templateCounts.set(templateKey, (templateCounts.get(templateKey) ?? 0) + 1);

    if (m.status === 'processing') processingCount += 1;
    if (m.status === 'error') errorCount += 1;
    const isMissingTranscript =
      m.status !== 'processing' && m.status !== 'error' && hasRecording && !hasTranscript;
    if (isMissingTranscript) missingTranscriptCount += 1;
    if (effectiveOpen > 0 || effectiveOverdue > 0) followUpRiskCount += 1;
    if (templateKey === 'customer' && !isLinked) unlinkedCustomerCount += 1;

    // Score risk meetings deterministically: error > overdue > processing > missing transcript > open actions.
    let severity = 0;
    if (m.status === 'error') severity += 100;
    if (effectiveOverdue > 0) severity += 60 + Math.min(20, effectiveOverdue * 5);
    if (m.status === 'processing') severity += 40;
    if (isMissingTranscript) severity += 25;
    if (effectiveOpen > 0) severity += 10 + Math.min(15, effectiveOpen * 2);

    if (severity > 0 && mid !== null) {
      const heldMs = Date.parse(heldAt);
      riskCandidates.push({
        severity,
        heldMs: Number.isFinite(heldMs) ? heldMs : 0,
        meeting: {
          id: mid,
          title: sanitizeInsightsText(m.title) || input.untitledMeetingLabel,
          status: m.status,
          heldAt,
          openActionCount: effectiveOpen,
          overdueCount: effectiveOverdue,
          hasRecording,
          hasTranscript,
        },
      });
    }

    const recorderId = normalizeUuid(m.recorderUserId);
    if (recorderId !== null) {
      const cur = recorderStats.get(recorderId) ?? {
        meetingsCount: 0,
        totalSeconds: 0,
        transcriptCount: 0,
        linkedCount: 0,
        openActionsCount: 0,
        overdueActionsCount: 0,
        decisionsCount: 0,
      };
      cur.meetingsCount += 1;
      cur.totalSeconds += sec;
      if (hasTranscript) cur.transcriptCount += 1;
      if (isLinked) cur.linkedCount += 1;
      cur.openActionsCount += effectiveOpen;
      cur.overdueActionsCount += effectiveOverdue;
      cur.decisionsCount += effectiveDecisions;
      recorderStats.set(recorderId, cur);
    }
  }

  const meetingCount = filtered.length;
  let windowWeeks = 1;
  if (input.filters.window === '7d') {
    windowWeeks = 1;
  } else if (input.filters.window === '30d') {
    windowWeeks = 30 / 7;
  } else if (input.filters.window === '90d') {
    windowWeeks = 90 / 7;
  } else if (earliestDay !== null && latestDay !== null) {
    windowWeeks = Math.max(1, (diffCalendarDays(earliestDay, latestDay) + 1) / 7);
  }
  const avgMeetingsPerWeek =
    meetingCount > 0 ? Math.round((meetingCount / windowWeeks) * 10) / 10 : 0;

  const totalMinutes = Math.round(totalSeconds / 60);
  const avgMinutesPerMeeting =
    timedMeetingCount > 0 ? Math.round(totalSeconds / 60 / timedMeetingCount) : 0;

  const openActionsCount = Math.max(meetingOpenActionsSum, scopedOpenRowsCount);
  const overdueActionsCount = scopedOverdueCount;
  const openActionRowsCount = Array.isArray(input.openActions?.rows) ? input.openActions.rows.length : 0;

  const platformBreakdown: Array<InsightsBreakdownItem<InsightsPlatformBucket>> = [
    ...platformCounts.entries(),
  ]
    .map(([key, count]) => ({ key, count, pct: pctOf(count, meetingCount) }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  const templateBreakdown: Array<InsightsBreakdownItem<InsightsTemplateBucket>> = [
    ...templateCounts.entries(),
  ]
    .map(([key, count]) => ({ key, count, pct: pctOf(count, meetingCount) }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  const leaderboard: RecorderLeaderboardRow[] = [...recorderStats.entries()]
    .map(([userId, stats]) => ({
      userId,
      name: sanitizeInsightsText(input.resolveMemberName(userId)) || input.unknownMemberLabel,
      meetingsCount: stats.meetingsCount,
      totalMinutes: Math.round(stats.totalSeconds / 60),
      transcriptCoveragePct: pctOf(stats.transcriptCount, stats.meetingsCount),
      crmProjectLinkagePct: pctOf(stats.linkedCount, stats.meetingsCount),
      openActionsCount: stats.openActionsCount,
      overdueActionsCount: stats.overdueActionsCount,
      decisionsCount: stats.decisionsCount,
    }))
    .sort(
      (a, b) =>
        b.meetingsCount - a.meetingsCount ||
        b.totalMinutes - a.totalMinutes ||
        a.name.localeCompare(b.name, 'vi') ||
        a.userId.localeCompare(b.userId),
    );

  riskCandidates.sort(
    (a, b) =>
      b.severity - a.severity ||
      b.heldMs - a.heldMs ||
      a.meeting.id.localeCompare(b.meeting.id),
  );

  return {
    filters: input.filters,
    todayDay,
    windowStartDay: startDay,
    totalLoadedMeetingsCount: allMeetings.length,
    meetingsCapped: allMeetings.length >= INSIGHTS_MEETINGS_LIMIT,
    actionsCapped:
      input.openActions?.hasMore === true ||
      safeNonNegativeInt(input.openActions?.totalOpen) > openActionRowsCount,
    decisionsCapped: input.decisions?.hasMore === true || input.decisions?.capped === true,
    kpis: {
      meetingCount,
      avgMeetingsPerWeek,
      totalSeconds,
      totalMinutes,
      timedMeetingCount,
      avgMinutesPerMeeting,
      recordingCoverageCount,
      recordingCoveragePct: pctOf(recordingCoverageCount, meetingCount),
      transcriptCoverageCount,
      transcriptCoveragePct: pctOf(transcriptCoverageCount, meetingCount),
      linkedCount,
      linkedPct: pctOf(linkedCount, meetingCount),
      openActionsCount,
      overdueActionsCount,
      unassignedActionsCount,
      decisionsCount,
      meetingsWithDecisionsCount: decisionsByMeeting.size,
    },
    risks: {
      totalRiskMeetingsCount: riskCandidates.length,
      processingCount,
      errorCount,
      missingTranscriptCount,
      followUpRiskCount,
      unlinkedCustomerCount,
      riskMeetings: riskCandidates.slice(0, RISK_MEETINGS_MAX).map((c) => c.meeting),
    },
    platformBreakdown,
    templateBreakdown,
    leaderboard,
    trackerSignals: normalizeTrackerSignals(input.trackerWeek),
    trimSignals: normalizeTrimSignals(input.loadWeek),
  };
}

/** Formats a deterministic plain-text Weekly Executive Digest (100% works with AI off, zero raw UUIDs). */
export function formatExecutiveDigest(input: {
  snapshot: TeamInsightsSnapshot;
  copy: TeamInsightsCopy;
  recorderFilterLabel: string;
  unavailableSources?: ReadonlyArray<'meetings' | 'actions' | 'decisions' | 'tracker' | 'load'>;
}): string {
  const { snapshot, copy } = input;
  const { kpis, risks } = snapshot;
  const unavailable = new Set(input.unavailableSources ?? []);
  const windowLabel = copy.windowLabels[snapshot.filters.window];
  const platformLabel =
    snapshot.filters.platform === 'all'
      ? copy.filterAll
      : copy.platformLabels[snapshot.filters.platform];
  const templateLabel =
    snapshot.filters.template === 'all'
      ? copy.filterAll
      : copy.templateLabels[snapshot.filters.template];
  const recorderLabel = sanitizeInsightsText(input.recorderFilterLabel) || copy.filterAll;

  const sections: string[] = [];
  const headerLines = [
    copy.digestHeading,
    copy.digestScope(windowLabel, recorderLabel, platformLabel, templateLabel),
  ];
  if (unavailable.size > 0) {
    const names = [...unavailable].map((src) => copy.sourceNames[src]).join(', ');
    headerLines.push(copy.digestUnavailableSources(names));
  }
  sections.push(headerLines.join('\n'));

  const totalDur = formatDurationLabel(kpis.totalMinutes, copy);
  const avgDur = formatDurationLabel(kpis.avgMinutesPerMeeting, copy);
  const actionsLine = unavailable.has('actions')
    ? `- ${copy.kpiActionsTitle}: ${copy.digestSourceUnavailableValue}`
    : `- ${copy.kpiActionsTitle}: ${kpis.openActionsCount} (${copy.kpiActionsDetail(kpis.overdueActionsCount, kpis.unassignedActionsCount)})`;
  const decisionsLine = unavailable.has('decisions')
    ? `- ${copy.kpiDecisionsTitle}: ${copy.digestSourceUnavailableValue}`
    : `- ${copy.kpiDecisionsTitle}: ${kpis.decisionsCount} (${copy.kpiDecisionsDetail(kpis.meetingsWithDecisionsCount)})`;

  sections.push(
    [
      copy.digestKpiSection,
      `- ${copy.kpiCadenceTitle}: ${kpis.meetingCount} (${copy.kpiCadenceDetail(String(kpis.avgMeetingsPerWeek), totalDur, avgDur)})`,
      `- ${copy.kpiCoverageTitle}: ${kpis.recordingCoveragePct}% / ${kpis.transcriptCoveragePct}% (${copy.kpiCoverageDetail(kpis.recordingCoverageCount, kpis.transcriptCoverageCount, kpis.meetingCount)})`,
      `- ${copy.kpiLinkageTitle}: ${kpis.linkedPct}% (${copy.kpiLinkageDetail(kpis.linkedCount, kpis.meetingCount)})`,
      actionsLine,
      decisionsLine,
    ].join('\n'),
  );

  const riskLines: string[] = [
    copy.digestRisksSection,
    `- ${copy.kpiRisksDetail(risks.errorCount, risks.processingCount, risks.missingTranscriptCount)}`,
  ];
  if (risks.unlinkedCustomerCount > 0) {
    riskLines.push(`- ${copy.unlinkedCustomerNote(risks.unlinkedCustomerCount)}`);
  }
  for (const rm of risks.riskMeetings) {
    const tags: string[] = [];
    if (rm.status === 'error') tags.push(copy.riskBadgeError);
    if (rm.status === 'processing') tags.push(copy.riskBadgeProcessing);
    if (rm.hasRecording && !rm.hasTranscript && rm.status !== 'error' && rm.status !== 'processing') {
      tags.push(copy.riskBadgeMissingTranscript);
    }
    if (rm.overdueCount > 0) tags.push(copy.riskBadgeOverdue(rm.overdueCount));
    if (rm.openActionCount > 0) tags.push(copy.riskBadgeOpenActions(rm.openActionCount));
    riskLines.push(`  * ${sanitizeInsightsText(rm.title)} (${tags.join(', ')})`);
  }
  sections.push(riskLines.join('\n'));

  if (snapshot.leaderboard.length > 0) {
    const lbLines: string[] = [copy.digestLeaderboardSection];
    for (const row of snapshot.leaderboard.slice(0, LEADERBOARD_DIGEST_MAX)) {
      const dur = formatDurationLabel(row.totalMinutes, copy);
      lbLines.push(
        `- ${sanitizeInsightsText(row.name)}: ${row.meetingsCount} (${dur}), ${copy.colTranscriptPct} ${row.transcriptCoveragePct}%, ${copy.colLinkagePct} ${row.crmProjectLinkagePct}%, ${copy.colOpenActions} ${row.openActionsCount}, ${copy.colDecisions} ${row.decisionsCount}`,
      );
    }
    sections.push(lbLines.join('\n'));
  }

  if (snapshot.trackerSignals && snapshot.trackerSignals.terms.length > 0) {
    const trackerLines: string[] = [copy.digestTrackerSection];
    for (const term of snapshot.trackerSignals.terms.slice(0, TRACKER_DIGEST_MAX)) {
      trackerLines.push(`- ${sanitizeInsightsText(term.term)}: ${copy.trackerHitCount(term.count)}`);
    }
    sections.push(trackerLines.join('\n'));
  }

  if (snapshot.trimSignals && snapshot.trimSignals.series.length > 0) {
    const trimLines: string[] = [copy.digestTrimSection];
    for (const s of snapshot.trimSignals.series.slice(0, TRIM_DIGEST_MAX)) {
      const avg = formatDurationLabel(s.averageMinutes, copy);
      trimLines.push(`- ${sanitizeInsightsText(s.title)} (${copy.trimSeriesBadge(s.meetings, avg)})`);
      for (const sig of s.signals) {
        trimLines.push(`  * ${sanitizeInsightsText(copy.trimSignalText(s, sig))}`);
      }
    }
    sections.push(trimLines.join('\n'));
  }

  return sections.join('\n\n');
}

/**
 * Builds an ADR-0047 compliant, length-capped Vy synthesis prompt using ONLY numeric aggregates
 * and fixed enum labels (zero draft transcripts, zero raw UUIDs, zero user-authored free text
 * such as meeting titles, series titles, display names, or tracker terms to prevent indirect
 * prompt injection into Vy's tool-using turn).
 */
export function buildTeamInsightsVyPrompt(input: {
  snapshot: TeamInsightsSnapshot;
  locale: InsightsLocale;
  copy: TeamInsightsCopy;
  unavailableSources?: ReadonlyArray<'meetings' | 'actions' | 'decisions' | 'tracker' | 'load'>;
}): string {
  const { snapshot, locale, copy } = input;
  const { kpis, risks } = snapshot;
  if (kpis.meetingCount === 0) return '';

  const unavailable = new Set(input.unavailableSources ?? []);
  const windowLabel = copy.windowLabels[snapshot.filters.window];
  const platformLabel =
    snapshot.filters.platform === 'all'
      ? copy.filterAll
      : copy.platformLabels[snapshot.filters.platform];
  const templateLabel =
    snapshot.filters.template === 'all'
      ? copy.filterAll
      : copy.templateLabels[snapshot.filters.template];
  const recorderScope =
    snapshot.filters.recorder === ''
      ? copy.filterAll
      : locale === 'en'
        ? '1 selected recorder'
        : '1 người ghi được chọn';

  const header =
    locale === 'en'
      ? 'Analyze these numeric team meeting aggregates only (do not run any write tools or modify any workspace records). Give 3 concise, constructive coaching recommendations to improve minutes hygiene, CRM/Project linkage, action follow-through, and recurring meeting efficiency:'
      : 'Chỉ phân tích các số liệu tổng hợp cuộc họp đội ngũ dưới đây (không thực hiện bất kỳ thao tác ghi hay thay đổi dữ liệu nào). Đề xuất 3 hành động ngắn gọn, mang tính xây dựng giúp đội ngũ cải thiện thói quen làm biên bản, gắn CRM/Dự án, xử lý việc sau họp và tinh gọn lịch họp định kỳ:';

  const totalDur = formatDurationLabel(kpis.totalMinutes, copy);
  const avgDur = formatDurationLabel(kpis.avgMinutesPerMeeting, copy);
  const lines: string[] = [
    header,
    '',
    copy.digestScope(windowLabel, recorderScope, platformLabel, templateLabel),
  ];

  if (unavailable.size > 0) {
    const names = [...unavailable].map((src) => copy.sourceNames[src]).join(', ');
    lines.push(copy.digestUnavailableSources(names));
  }

  lines.push(
    '',
    copy.digestKpiSection,
    `- ${copy.kpiCadenceTitle}: ${kpis.meetingCount} (${copy.kpiCadenceDetail(String(kpis.avgMeetingsPerWeek), totalDur, avgDur)})`,
    `- ${copy.kpiCoverageTitle}: ${kpis.recordingCoveragePct}% / ${kpis.transcriptCoveragePct}% (${copy.kpiCoverageDetail(kpis.recordingCoverageCount, kpis.transcriptCoverageCount, kpis.meetingCount)})`,
    `- ${copy.kpiLinkageTitle}: ${kpis.linkedPct}% (${copy.kpiLinkageDetail(kpis.linkedCount, kpis.meetingCount)})`,
    unavailable.has('actions')
      ? `- ${copy.kpiActionsTitle}: ${copy.digestSourceUnavailableValue}`
      : `- ${copy.kpiActionsTitle}: ${kpis.openActionsCount} (${copy.kpiActionsDetail(kpis.overdueActionsCount, kpis.unassignedActionsCount)})`,
    unavailable.has('decisions')
      ? `- ${copy.kpiDecisionsTitle}: ${copy.digestSourceUnavailableValue}`
      : `- ${copy.kpiDecisionsTitle}: ${kpis.decisionsCount} (${copy.kpiDecisionsDetail(kpis.meetingsWithDecisionsCount)})`,
    '',
    copy.digestRisksSection,
    `- ${copy.kpiRisksTitle}: ${risks.totalRiskMeetingsCount} (${copy.kpiRisksDetail(risks.errorCount, risks.processingCount, risks.missingTranscriptCount)})`,
    `- ${
      locale === 'en'
        ? `Meetings with open follow-ups: ${risks.followUpRiskCount}; unlinked customer meetings: ${risks.unlinkedCustomerCount}`
        : `Cuộc họp còn đầu việc mở: ${risks.followUpRiskCount}; cuộc họp khách hàng chưa gắn CRM/Dự án: ${risks.unlinkedCustomerCount}`
    }`,
  );

  if (snapshot.leaderboard.length > 0) {
    lines.push('', copy.digestLeaderboardSection);
    snapshot.leaderboard.slice(0, LEADERBOARD_DIGEST_MAX).forEach((row, idx) => {
      const dur = formatDurationLabel(row.totalMinutes, copy);
      const anonLabel = locale === 'en' ? `Recorder #${idx + 1}` : `Thành viên #${idx + 1}`;
      lines.push(
        `- ${anonLabel}: ${row.meetingsCount} (${dur}), ${copy.colTranscriptPct} ${row.transcriptCoveragePct}%, ${copy.colLinkagePct} ${row.crmProjectLinkagePct}%, ${copy.colOpenActions} ${row.openActionsCount}, ${copy.colDecisions} ${row.decisionsCount}`,
      );
    });
  }

  if (snapshot.trackerSignals && !unavailable.has('tracker')) {
    const totalHits = snapshot.trackerSignals.terms.reduce((sum, t) => sum + t.count, 0);
    lines.push(
      '',
      copy.digestTrackerSection,
      `- ${
        locale === 'en'
          ? `Tracked terms: ${snapshot.trackerSignals.tracked}, matched terms: ${snapshot.trackerSignals.terms.length}, total mentions: ${totalHits} across ${snapshot.trackerSignals.meetings} meetings`
          : `Từ khóa đang theo dõi: ${snapshot.trackerSignals.tracked}, có xuất hiện: ${snapshot.trackerSignals.terms.length}, tổng lượt nhắc: ${totalHits} trong ${snapshot.trackerSignals.meetings} cuộc họp`
      }`,
    );
  }

  if (snapshot.trimSignals && !unavailable.has('load') && snapshot.trimSignals.series.length > 0) {
    let fewPeople = 0;
    let noMinutes = 0;
    let itemsPiling = 0;
    for (const s of snapshot.trimSignals.series) {
      if (s.signals.includes('few_people')) fewPeople += 1;
      if (s.signals.includes('no_minutes')) noMinutes += 1;
      if (s.signals.includes('items_piling')) itemsPiling += 1;
    }
    lines.push(
      '',
      copy.digestTrimSection,
      `- ${
        locale === 'en'
          ? `Flagged recurring series: ${snapshot.trimSignals.series.length} (few attendees: ${fewPeople}, missing minutes: ${noMinutes}, piling open items: ${itemsPiling})`
          : `Chuỗi họp định kỳ cần xem xét: ${snapshot.trimSignals.series.length} (ít người tham dự: ${fewPeople}, thiếu biên bản: ${noMinutes}, việc mở tích tụ: ${itemsPiling})`
      }`,
    );
  }

  const combined = lines.join('\n');
  return sliceUtf16Safe(combined, INSIGHTS_VY_PROMPT_MAX_CHARS).trim();
}
