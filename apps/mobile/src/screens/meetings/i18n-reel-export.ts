// SPDX-License-Identifier: AGPL-3.0-only
// VI/EN strings for the minutes export sheet and the multi-meeting Highlight Reel (issue #12394).

import type { Locale } from '../approvals/format.ts';

const VI = {
  exportOpen: 'Xuất biên bản',
  exportTitle: 'Xuất và chia sẻ biên bản',
  presetExecutive: 'Thẻ tóm tắt nhanh',
  presetFormal: 'Biên bản đầy đủ',
  presetChecklist: 'Danh sách việc cần làm',
  includeHighlights: 'Kèm mục lục đoạn nổi bật',
  highlightsHeading: 'Đoạn nổi bật',
  highlightsError: 'Chưa tải được đoạn nổi bật. Hãy tắt mục lục hoặc thử lại.',
  draftIndex: 'Đang có bản nháp bản ghi lời nên chưa có mục lục đoạn nổi bật.',
  noCaptions: 'Đoạn này chưa có phụ đề.',
  privacy: 'Chỉ nội dung đã công bố. Email và đường dẫn đã được gỡ.',
  redacted: 'Biên bản có phần đã che thông tin.',
  preview: 'Xem trước',
  blockedUnpublished: 'Biên bản chưa được công bố nên chưa thể xuất.',
  blockedTainted: 'Biên bản có nội dung AI chưa được sửa tay nên chưa thể xuất.',
  blockedEmpty: 'Chưa có nội dung cho mẫu này.',
  share: 'Chia sẻ',
  copy: 'Sao chép',
  copied: 'Đã sao chép.',
  shareFailed: 'Không mở được bảng chia sẻ.',
  copyFailed: 'Không sao chép được.',
  close: 'Đóng',
  reelOpen: 'Cuộn đoạn nổi bật',
  reelTitle: 'Cuộn đoạn nổi bật',
  scopeAll: 'Gần đây',
  scopeMine: 'Của tôi',
  loading: 'Đang tải đoạn nổi bật...',
  empty: 'Chưa có đoạn nổi bật nào.',
  loadError: 'Chưa tải được đoạn nổi bật.',
  partial: 'Một số cuộc họp chưa tải được.',
  retry: 'Thử lại',
  counter: '{current} / {total}',
  play: 'Phát',
  pause: 'Tạm dừng',
  previous: 'Trước',
  next: 'Tiếp',
  speed: 'Tốc độ {rate}x',
  openMeeting: 'Mở cuộc họp',
  noAudio: 'Đoạn này không có âm thanh.',
  audioError: 'Không phát được âm thanh.',
  copyClipLink: 'Sao chép liên kết nội bộ',
  shareClipLink: 'Chia sẻ liên kết nội bộ',
  untitled: 'Cuộc họp chưa đặt tên',
};

export type ReelExportKey = keyof typeof VI;

const EN: Record<ReelExportKey, string> = {
  exportOpen: 'Export minutes',
  exportTitle: 'Export and share minutes',
  presetExecutive: 'Executive summary card',
  presetFormal: 'Formal business minutes',
  presetChecklist: 'Action items checklist',
  includeHighlights: 'Include highlights index',
  highlightsHeading: 'Highlights',
  highlightsError: 'Could not load highlights. Turn the index off or try again.',
  draftIndex: 'A draft transcript is open, so the highlights index is unavailable.',
  noCaptions: 'This clip has no captions yet.',
  privacy: 'Published content only. Emails and links are removed.',
  redacted: 'These minutes contain redacted text.',
  preview: 'Preview',
  blockedUnpublished: 'These minutes are not published yet, so they cannot be exported.',
  blockedTainted: 'These minutes contain AI text nobody has edited, so they cannot be exported.',
  blockedEmpty: 'There is nothing to show in this preset.',
  share: 'Share',
  copy: 'Copy',
  copied: 'Copied.',
  shareFailed: 'Could not open the share sheet.',
  copyFailed: 'Could not copy.',
  close: 'Close',
  reelOpen: 'Highlight reel',
  reelTitle: 'Highlight reel',
  scopeAll: 'All recent',
  scopeMine: 'Mine',
  loading: 'Loading highlights...',
  empty: 'No highlights yet.',
  loadError: 'Could not load highlights.',
  partial: 'Some meetings could not be loaded.',
  retry: 'Try again',
  counter: '{current} / {total}',
  play: 'Play',
  pause: 'Pause',
  previous: 'Previous',
  next: 'Next',
  speed: 'Speed {rate}x',
  openMeeting: 'Open meeting',
  noAudio: 'This clip has no audio.',
  audioError: 'Could not play the audio.',
  copyClipLink: 'Copy internal link',
  shareClipLink: 'Share internal link',
  untitled: 'Untitled meeting',
};

export const REEL_EXPORT_MESSAGES: Readonly<Record<'vi' | 'en', Readonly<Record<ReelExportKey, string>>>> = { vi: VI, en: EN };

export function reelText(locale: Locale, key: ReelExportKey, values?: Record<string, string>): string {
  let out: string = REEL_EXPORT_MESSAGES[locale === 'vi' ? 'vi' : 'en'][key];
  for (const [name, value] of Object.entries(values ?? {})) {
    out = out.replace(`{${name}}`, () => value);
  }
  return out;
}
