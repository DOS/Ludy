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
    id: 'v0.3.114',
    version: 'v0.3.114',
    date: '2027-01-01',
    title: {
      vi: 'Thanh trên gọn hơn và thêm gói điều phối Vy',
      en: 'Cleaner top bar and new Vy dispatch packs',
    },
    highlights: [
      {
        vi: 'Cố định nút tạo nhanh (+) ở góc phải, tách rõ số thông báo chưa đọc và thêm mục Có gì mới & Trợ giúp.',
        en: 'Locked the quick-create (+) button on the right, made unread notification counts clear, and added What\'s New & Help.',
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
