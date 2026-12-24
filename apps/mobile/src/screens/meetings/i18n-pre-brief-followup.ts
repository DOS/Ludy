// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained VI/EN strings for Mobile Pre-Meeting Brief sheet/pre-record card
// and Post-Meeting Quick Follow-up bar (issue #12446). Keeps apps/mobile/src/i18n.ts untouched.

import type { Locale } from '../approvals/format.ts';

const VI = {
  preBriefTrigger: 'Tóm tắt trước họp',
  preBriefTriggerA11y: 'Xem tóm tắt trước họp cho {title}',
  preBriefTitle: 'Tóm tắt trước họp',
  preBriefCardToggleExpand: 'Mở rộng',
  preBriefCardToggleCollapse: 'Thu gọn',
  preBriefCardToggleA11y: 'Bật hoặc tắt thẻ tóm tắt trước họp',
  preBriefLoading: 'Đang tải ngữ cảnh cuộc họp...',
  preBriefOfflineNotice: 'Đang ngoại tuyến. Hiển thị ngữ cảnh gần nhất đã lưu trên máy.',
  preBriefOfflineEmpty: 'Đang ngoại tuyến và chưa có ngữ cảnh nào được lưu trên máy.',
  preBriefNoAiHint: 'Hoạt động không cần AI. Dữ liệu được tổng hợp trực tiếp từ lịch sử cuộc họp và khách hàng.',
  preBriefEmpty: 'Chưa có quyết định, việc cần làm hay cơ hội nào trước cuộc họp này.',
  preBriefError: 'Chưa tải được tóm tắt trước họp. Bạn vẫn có thể ghi âm ngay.',
  preBriefRetry: 'Thử lại',
  preBriefRetryA11y: 'Thử tải lại tóm tắt trước họp',
  preBriefCustomerHeading: 'Khách hàng và người tham dự',
  preBriefAttendeesCount: '{count} người được mời',
  preBriefDealsHeading: 'Cơ hội đang mở',
  preBriefDealClose: 'Dự kiến chốt: {date}',
  preBriefMoreDeals: 'Còn thêm cơ hội khác.',
  preBriefPreviousHeading: 'Cuộc họp trước: {title}',
  preBriefDecisionsHeading: 'Quyết định đã công bố trước đó',
  preBriefMoreDecisions: '+{count} quyết định khác',
  preBriefOpenActionsHeading: 'Việc cần làm đang mở',
  preBriefMoreActions: '+{count} việc cần làm khác',
  preBriefDueOn: 'Hạn: {date}',
  preBriefUnassigned: 'Chưa giao việc',
  preBriefCachedBadge: 'Dữ liệu đã lưu',
  preBriefRecordNow: 'Ghi âm ngay',
  preBriefRecordNowA11y: 'Ghi âm ngay cho {title}',
  preBriefRecordingActiveHint: 'Đang có phiên ghi âm khác hoạt động.',
  preBriefOfflineRecordHint: 'Đang ngoại tuyến: không thể bắt đầu ghi âm mới.',
  preBriefViewerReadOnly: 'Tài khoản chỉ xem không thể bắt đầu ghi âm.',
  preBriefPendingUploadHint: 'Bản ghi của cuộc họp này đang chờ tải lên.',
  preBriefAlreadyRecordedHint: 'Cuộc họp này đã có bản ghi.',
  preBriefClose: 'Đóng',
  preBriefCloseA11y: 'Đóng bảng tóm tắt trước họp',
  preBriefUntitled: 'Cuộc họp chưa đặt tên',
  followupBarHeading: 'Theo sát sau họp',
  followupPublishedBadge: 'Đã công bố',
  followupOfflineBadge: 'Ngoại tuyến',
  followupDraftGatedTitle: 'Xuất bản biên bản trước',
  followupDraftGatedBody:
    'Chỉ có thể chia sẻ hoặc sao chép tóm tắt theo sát sau khi biên bản đã được xuất bản. Bản nháp chưa công bố sẽ không bao giờ bị lộ.',
  followupTaintedNotice: 'Biên bản có nội dung AI chưa chỉnh tay. Hãy kiểm tra trước khi chia sẻ.',
  followupShare: 'Chia sẻ theo sát',
  followupShareA11y: 'Chia sẻ tóm tắt theo sát đã công bố',
  followupCopy: 'Sao chép theo sát',
  followupCopyA11y: 'Sao chép tóm tắt theo sát đã công bố',
  followupOpenApprovals: 'Mở hàng đợi duyệt',
  followupOpenApprovalsA11y: 'Chuyển đến hàng đợi phê duyệt',
  followupCopied: 'Đã sao chép nội dung theo sát.',
  followupShared: 'Đã mở bảng chia sẻ.',
  followupShareFailed: 'Không mở được bảng chia sẻ.',
  followupCopyFailed: 'Không sao chép được nội dung theo sát.',
  followupEmptyPublished: 'Biên bản đã công bố chưa có quyết định hoặc việc cần làm nào để chia sẻ.',
  followupRecapHeader: 'Theo sát sau họp',
  followupRecapDate: 'Thời gian: {date}',
  followupRecapDecisions: 'Quyết định chính',
  followupRecapActions: 'Việc cần làm đang mở',
  followupRecapSummary: 'Tóm tắt',
  followupRecapMoreDecisions: '(+{count} quyết định khác)',
  followupRecapMoreActions: '(+{count} việc cần làm khác)',
};

export type PreBriefFollowupKey = keyof typeof VI;

const EN: Record<PreBriefFollowupKey, string> = {
  preBriefTrigger: 'Pre-meeting brief',
  preBriefTriggerA11y: 'View pre-meeting brief for {title}',
  preBriefTitle: 'Pre-meeting brief',
  preBriefCardToggleExpand: 'Expand',
  preBriefCardToggleCollapse: 'Collapse',
  preBriefCardToggleA11y: 'Toggle pre-meeting brief card',
  preBriefLoading: 'Loading meeting context...',
  preBriefOfflineNotice: 'Offline mode. Showing the latest context saved on this device.',
  preBriefOfflineEmpty: 'Offline and no meeting context is saved on this device yet.',
  preBriefNoAiHint: 'Works without AI. Context is compiled directly from prior meetings and customer records.',
  preBriefEmpty: 'No prior decisions, open actions, or deals found for this meeting yet.',
  preBriefError: 'Could not load the pre-meeting brief. You can still start recording.',
  preBriefRetry: 'Try again',
  preBriefRetryA11y: 'Retry loading pre-meeting brief',
  preBriefCustomerHeading: 'Customer and attendees',
  preBriefAttendeesCount: '{count} invitees',
  preBriefDealsHeading: 'Open deals',
  preBriefDealClose: 'Expected close: {date}',
  preBriefMoreDeals: 'More open deals available.',
  preBriefPreviousHeading: 'Previous meeting: {title}',
  preBriefDecisionsHeading: 'Prior published decisions',
  preBriefMoreDecisions: '+{count} more decisions',
  preBriefOpenActionsHeading: 'Open action items',
  preBriefMoreActions: '+{count} more action items',
  preBriefDueOn: 'Due: {date}',
  preBriefUnassigned: 'Not assigned',
  preBriefCachedBadge: 'Saved offline',
  preBriefRecordNow: 'Record now',
  preBriefRecordNowA11y: 'Record now for {title}',
  preBriefRecordingActiveHint: 'Another recording is currently active.',
  preBriefOfflineRecordHint: 'Offline mode: cannot start a new recording.',
  preBriefViewerReadOnly: 'Viewers cannot start a recording.',
  preBriefPendingUploadHint: 'A recording for this event is already queued for upload.',
  preBriefAlreadyRecordedHint: 'This meeting already has a recording.',
  preBriefClose: 'Close',
  preBriefCloseA11y: 'Close pre-meeting brief sheet',
  preBriefUntitled: 'Untitled meeting',
  followupBarHeading: 'Quick post-meeting follow-up',
  followupPublishedBadge: 'Published',
  followupOfflineBadge: 'Offline',
  followupDraftGatedTitle: 'Publish minutes first',
  followupDraftGatedBody:
    'Follow-up recaps can only be shared or copied after minutes are published. Unpublished drafts are never leaked.',
  followupTaintedNotice: 'These minutes contain unedited AI text. Review before sharing.',
  followupShare: 'Share follow-up',
  followupShareA11y: 'Share published follow-up recap',
  followupCopy: 'Copy follow-up',
  followupCopyA11y: 'Copy published follow-up recap',
  followupOpenApprovals: 'Open pending approvals',
  followupOpenApprovalsA11y: 'Jump to pending approvals',
  followupCopied: 'Follow-up recap copied.',
  followupShared: 'Share sheet opened.',
  followupShareFailed: 'Could not open share sheet.',
  followupCopyFailed: 'Could not copy follow-up recap.',
  followupEmptyPublished: 'Published minutes have no decisions or open action items to share yet.',
  followupRecapHeader: 'Post-meeting follow-up',
  followupRecapDate: 'Date: {date}',
  followupRecapDecisions: 'Key decisions',
  followupRecapActions: 'Open action items',
  followupRecapSummary: 'Summary',
  followupRecapMoreDecisions: '(+{count} more decisions)',
  followupRecapMoreActions: '(+{count} more action items)',
};

export const PRE_BRIEF_FOLLOWUP_MESSAGES: Readonly<
  Record<'vi' | 'en', Readonly<Record<PreBriefFollowupKey, string>>>
> = { vi: VI, en: EN };

export function preBriefText(
  locale: Locale,
  key: PreBriefFollowupKey,
  values?: Record<string, string>,
): string {
  const dict = PRE_BRIEF_FOLLOWUP_MESSAGES[locale === 'en' ? 'en' : 'vi'];
  let out: string = dict[key];
  if (values) {
    for (const [name, value] of Object.entries(values)) {
      const token = `{${name}}`;
      if (out.includes(token)) {
        out = out.split(token).join(value);
      }
    }
  }
  return out;
}
