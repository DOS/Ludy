// SPDX-License-Identifier: AGPL-3.0-only
// Read-only sample meeting shown on first use when a member's Meetings list is empty (#6178).
// Built from a fixed Vietnamese script in code with fictional speakers, zero contacts, canned minutes/decisions/action items, and zero AI calls.
// Excluded by construction from search, MCP, exports, notifications, morning brief, audit meeting counts, billing, and AI budgets.
import { z } from 'zod';

export const SAMPLE_MEETING_ROUTE_ID = 'sample';

export const zMeetingSampleStatusInput = z.strictObject({});
export const zMeetingSampleStatus = z.strictObject({
  dismissed: z.boolean(),
});
export type MeetingSampleStatus = z.infer<typeof zMeetingSampleStatus>;

export const zMeetingSampleDismissInput = z.strictObject({});
export const zMeetingSampleDismissResult = z.strictObject({
  dismissed: z.literal(true),
});
export type MeetingSampleDismissResult = z.infer<typeof zMeetingSampleDismissResult>;

export interface SampleMeetingActionItem {
  readonly id: string;
  readonly title: string;
  readonly owner: string;
  readonly dueLabel: string;
  readonly transcriptSeconds: number;
}

export interface SampleMeetingTranscriptLine {
  readonly id: string;
  readonly startSeconds: number;
  readonly speaker: string;
  readonly text: string;
}

export interface SampleMeetingData {
  readonly id: typeof SAMPLE_MEETING_ROUTE_ID;
  readonly title: string;
  readonly heldAtLabel: string;
  readonly durationLabel: string;
  readonly visibilityLabel: string;
  readonly speakersLabel: string;
  readonly summary: string;
  readonly decisions: readonly string[];
  readonly actionItems: readonly SampleMeetingActionItem[];
  readonly transcript: readonly SampleMeetingTranscriptLine[];
}

// Fixed Vietnamese meeting script kept in code: fictional names only, zero emails/phones/real contacts.
const FIXED_VN_TRANSCRIPT: readonly SampleMeetingTranscriptLine[] = [
  {
    id: 'sample-seg-1',
    startSeconds: 8,
    speaker: 'Minh (Giám đốc)',
    text: 'Chào Lan và Hùng, tuần này mình chốt nhanh lịch giao đơn cho ba khách mới và rà lại quy trình báo giá nhé.',
  },
  {
    id: 'sample-seg-2',
    startSeconds: 95,
    speaker: 'Lan (Kinh doanh)',
    text: 'Bên khách hàng khu vực miền Trung vừa xác nhận chốt gói tiêu chuẩn. Họ cần bản báo giá có ký số trước thứ Năm tuần này.',
  },
  {
    id: 'sample-seg-3',
    startSeconds: 210,
    speaker: 'Hùng (Vận hành)',
    text: 'Kho đã kiểm đủ hàng cho ba đơn mới. Chỉ có mẫu bao bì mới sẽ về kịp chiều thứ Tư nên mình hẹn giao lô đầu từ sáng thứ Năm.',
  },
  {
    id: 'sample-seg-4',
    startSeconds: 365,
    speaker: 'Minh (Giám đốc)',
    text: 'Vậy mình thống nhất hai việc: thứ nhất, dùng bảng giá mới áp dụng từ đầu tháng tới; thứ hai, giữ thời hạn phản hồi báo giá trong vòng 24 giờ.',
  },
  {
    id: 'sample-seg-5',
    startSeconds: 512,
    speaker: 'Lan (Kinh doanh)',
    text: 'Em sẽ gửi lại bản tóm tắt điều khoản thanh toán để khách kiểm trước khi xuất hóa đơn đợt một.',
  },
  {
    id: 'sample-seg-6',
    startSeconds: 670,
    speaker: 'Hùng (Vận hành)',
    text: 'Em phụ trách kiểm kê bao bì trước 16 giờ thứ Tư và cập nhật trạng thái giao hàng lên bảng theo dõi chung.',
  },
];

export function getSampleMeetingData(locale: 'vi' | 'en'): SampleMeetingData {
  if (locale === 'en') {
    return {
      id: SAMPLE_MEETING_ROUTE_ID,
      title: 'Weekly operations & sales review (Sample)',
      heldAtLabel: 'Sample session (read-only)',
      durationLabel: '12 min 30 sec',
      visibilityLabel: 'Example only',
      speakersLabel: 'Minh (Director), Lan (Sales), Hùng (Operations)',
      summary:
        'Reviewed three incoming customer orders, confirmed stock readiness, and agreed on response timelines before invoicing. Script below is the built-in Vietnamese sample recording.',
      decisions: [
        'Apply the updated standard price list starting next month.',
        'Keep turnaround time for signed quotes within 24 hours.',
        'Schedule initial fulfillment from Thursday morning once packaging arrives Wednesday afternoon.',
      ],
      actionItems: [
        {
          id: 'sample-act-1',
          title: 'Send e-signed quote to Central region customer',
          owner: 'Lan (Sales)',
          dueLabel: 'This Thursday',
          transcriptSeconds: 95,
        },
        {
          id: 'sample-act-2',
          title: 'Verify packaging stock before batch handover',
          owner: 'Hùng (Operations)',
          dueLabel: 'Wednesday 16:00',
          transcriptSeconds: 670,
        },
        {
          id: 'sample-act-3',
          title: 'Confirm payment milestone terms ahead of first invoice',
          owner: 'Lan (Sales)',
          dueLabel: 'Tomorrow afternoon',
          transcriptSeconds: 512,
        },
      ],
      transcript: FIXED_VN_TRANSCRIPT,
    };
  }

  return {
    id: SAMPLE_MEETING_ROUTE_ID,
    title: 'Họp giao ban đầu tuần: Vận hành & Kinh doanh',
    heldAtLabel: 'Phiên mẫu (chỉ đọc)',
    durationLabel: '12 phút 30 giây',
    visibilityLabel: 'Chỉ là ví dụ',
    speakersLabel: 'Minh (Giám đốc), Lan (Kinh doanh), Hùng (Vận hành)',
    summary:
      'Đội ngũ rà soát ba đơn hàng mới, xác nhận tồn kho sẵn sàng và thống nhất thời hạn gửi báo giá có ký số trước khi xuất hóa đơn đợt một.',
    decisions: [
      'Áp dụng bảng giá tiêu chuẩn mới từ đầu tháng tới.',
      'Giữ cam kết phản hồi và gửi báo giá trong vòng 24 giờ.',
      'Bắt đầu giao lô đầu tiên từ sáng thứ Năm sau khi nhận đủ bao bì chiều thứ Tư.',
    ],
    actionItems: [
      {
        id: 'sample-act-1',
        title: 'Gửi báo giá ký số cho khách hàng khu vực miền Trung',
        owner: 'Lan (Kinh doanh)',
        dueLabel: 'Thứ Năm tuần này',
        transcriptSeconds: 95,
      },
      {
        id: 'sample-act-2',
        title: 'Kiểm kê mẫu bao bì mới trước giờ xuất kho',
        owner: 'Hùng (Vận hành)',
        dueLabel: '16:00 thứ Tư',
        transcriptSeconds: 670,
      },
      {
        id: 'sample-act-3',
        title: 'Gửi xác nhận điều khoản thanh toán trước khi xuất hóa đơn đợt một',
        owner: 'Lan (Kinh doanh)',
        dueLabel: 'Chiều mai',
        transcriptSeconds: 512,
      },
    ],
    transcript: FIXED_VN_TRANSCRIPT,
  };
}
