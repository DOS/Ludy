// SPDX-License-Identifier: AGPL-3.0-only
// Bilingual release highlights and fail-safe localStorage seen-state helpers for the top-right What's New & Help popover (#14200).
// Pure client helpers with zero server calls or AI usage; storage errors never break rendering.

export const WHATS_NEW_SEEN_KEY = 'ludy:whats-new-seen';

export interface LocalizedText {
  readonly vi: string;
  readonly en: string;
}

export interface WhatsNewEntry {
  readonly id: string;
  readonly version: string;
  readonly date: string;
  readonly title: LocalizedText;
  readonly highlights: readonly LocalizedText[];
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export const WHATS_NEW_ENTRIES: readonly WhatsNewEntry[] = [
  {
    id: 'v0.3.115',
    version: 'v0.3.115',
    date: '2027-01-01',
    title: {
      vi: 'Thanh trên liền mạch, gửi tin phát hành tự động và gói Vy mới',
      en: 'Unified top bar, automatic release updates, and new Vy packs',
    },
    highlights: [
      {
        vi: 'Hợp nhất thanh tiêu đề không viền kéo thả được trên Ludy Desktop macOS; cố định nút tạo nhanh (+), tách rõ số thông báo chưa đọc, thêm mục Có gì mới & Trợ giúp và bỏ thanh cập nhật màu tím để tải lại tức thì.',
        en: 'Added a unified draggable frameless macOS title bar in Ludy Desktop, locked the quick-create (+) button, clarified the unread bell badge, added What\'s New & Help, and removed the purple update banner with instant refresh.',
      },
      {
        vi: 'Tự động gửi bản tin cập nhật tiếng Việt chi tiết tới Telegram và Zalo Bot sau khi triển khai Production.',
        en: 'Added automatic Vietnamese release changelog broadcasts to Telegram and Zalo Bot after Production deploys.',
      },
      {
        vi: 'Mở xem trước Đơn bán hàng nhanh hơn; thêm gói điều phối Vy cho nợ xấu, dự báo dòng tiền, quyết toán thuế TNCN năm, tốc độ ký lô và sức khỏe đặt cọc eSign; bổ sung cảnh báo đánh giá lại tỷ giá trong Flows và sửa hiển thị Lịch di động cùng thuế Dự án.',
        en: 'Faster Sales Orders previews, new Vy dispatch packs for bad debt and cash forecast, annual PIT reconciliation, eSign bulk velocity and deposit health, an FX revaluation Flows alert, plus mobile Calendar and Projects fixes.',
      },
    ],
  },
  {
    id: 'v0.3.114',
    version: 'v0.3.114',
    date: '2027-01-01',
    title: {
      vi: 'Cập nhật thuế GTGT mặc định, gói điều phối Vy và cảnh báo Flows mới',
      en: 'Default VAT update, new Vy dispatch packs, and Flows alerts',
    },
    highlights: [
      {
        vi: 'Tự động chuyển thuế GTGT mặc định tại Việt Nam từ 8% sang 10% sau ngày 2026-12-31 và cải thiện độ tương phản @mention ở chế độ tối.',
        en: 'Switched Vietnam default VAT rate from 8% to 10% after 2026-12-31 and improved dark-mode @mention contrast.',
      },
      {
        vi: 'Vy hỗ trợ thêm gói rà soát sức khỏe sổ sách, chấm công ngoại lệ và nghĩa vụ hợp đồng eSign.',
        en: 'Vy now dispatches packs for books health checks, timesheet exceptions, and eSign obligations.',
      },
      {
        vi: 'Tự động hóa Flows bổ sung cảnh báo tạm ứng quá hạn, tồn kho thấp và xem trước chứng từ nhanh hơn.',
        en: 'Flows adds overdue-advance and low-stock triggers alongside faster document previews.',
      },
    ],
  },
  {
    id: 'v0.3.113',
    version: 'v0.3.113',
    date: '2026-12-31',
    title: {
      vi: 'Tải việc nhanh hơn và cảnh báo Flows mới',
      en: 'Faster task previews and new Flows alerts',
    },
    highlights: [
      {
        vi: 'Xem chi tiết công việc mượt hơn nhờ tải trước khi rê chuột, đồng bộ POS an toàn hơn khi đối chiếu thuế.',
        en: 'Smoother task loading with hover prefetch and safer POS sync with tax dry-run readiness.',
      },
      {
        vi: 'Thêm cảnh báo Flows cho chênh lệch số dư ngân hàng và giới hạn làm thêm giờ nhân sự.',
        en: 'Added Flows alerts for bank balance mismatches and HR overtime cap warnings.',
      },
      {
        vi: 'Cải thiện nhắc đợt thanh toán eSign và giữ đúng thông tin bản nháp Mail giữa các thư mục.',
        en: 'Improved eSign installment reminders and preserved Mail draft metadata across folders.',
      },
    ],
  },
] as const;

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function getLatestWhatsNewId(entries: readonly WhatsNewEntry[] = WHATS_NEW_ENTRIES): string | null {
  return entries[0]?.id ?? null;
}

export function readSeenWhatsNewId(storage?: StorageLike | null): string | null {
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const value = store.getItem(WHATS_NEW_SEEN_KEY);
    return typeof value === 'string' && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function hasUnseenWhatsNew(
  seenId: string | null | undefined,
  entries: readonly WhatsNewEntry[] = WHATS_NEW_ENTRIES,
): boolean {
  const latestId = getLatestWhatsNewId(entries);
  if (!latestId) return false;
  return seenId !== latestId;
}

export function markWhatsNewSeen(
  id: string | null = getLatestWhatsNewId(),
  storage?: StorageLike | null,
): boolean {
  if (!id) return false;
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    store.setItem(WHATS_NEW_SEEN_KEY, id);
    return true;
  } catch {
    return false;
  }
}
