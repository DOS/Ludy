// SPDX-License-Identifier: AGPL-3.0-only
// How often `holdsContactDetail` flags ordinary Vietnamese business text that holds no way to reach a person (the L-c note of #8987). The numbers are measured, not wished for: the lines below are typical
// invoices, tax and bank numbers, quantity lists, room numbers, versions, money tables and code lists, all invented. `flagged` of each group lists the lines the rule flags today; the test fails when that set
// moves in either direction, so a change to the rule shows its effect on this corpus in the diff. It does not say the rule is right about those lines: a ten-digit tax code reads exactly like a phone number.
import { describe, expect, it } from 'vitest';
import { holdsContactDetail } from '../src/contact-detail.ts';

interface Group {
  readonly lines: readonly string[];
  readonly flagged: readonly string[];
}

const CORPUS: Readonly<Record<string, Group>> = {
  'invoice and document numbers': {
    lines: [
      'Hóa đơn số 0001234 ngày 05/12/2026 đã được phát hành',
      'Hóa đơn GTGT 1C26TAA số 00000123, tổng tiền 15.400.000 đ',
      'Số hóa đơn: 0000458 - Ký hiệu: C26TMB',
      'Đơn hàng DH-2026-001245 đã giao cho khách',
      'Phiếu thu PT000187 ngày 12.12.2026 số tiền 3.200.000đ',
      'Hợp đồng số 45/2026/HĐMB-ABC ký ngày 01/11/2026',
      'Báo giá BG-202612-0034 có hiệu lực 30 ngày',
      'Phiếu xuất kho PXK00921 gồm 12 mặt hàng',
      'Biên bản nghiệm thu số 07/BBNT ngày 28/11/2026',
      'Mã tra cứu hóa đơn: 8H4K2P9QX7',
    ],
    flagged: [
      'Đơn hàng DH-2026-001245 đã giao cho khách',
      'Báo giá BG-202612-0034 có hiệu lực 30 ngày',
    ],
  },
  'tax, bank and id numbers': {
    lines: [
      'Mã số thuế công ty: 0312345678',
      'MST chi nhánh 0312345678-001, địa chỉ quận 3',
      'Số tài khoản 1903 4567 8901 tại Techcombank chi nhánh Sài Gòn',
      'STK: 0123456789012 - Ngân hàng Vietcombank',
      'Số CCCD của người đại diện: 079123456789',
      'Mã số BHXH 7912345678 của nhân viên Lan',
      'Mã số doanh nghiệp 0101234567 đăng ký lần đầu ngày 10/03/2019',
      'Số tài khoản nhận tiền: 9704 1234 5678 9012',
      'Mã khách hàng KH0012345 thuộc nhóm bán lẻ',
      'Số hợp đồng lao động 126/2026/HĐLĐ',
    ],
    flagged: [
      'Mã số thuế công ty: 0312345678',
      'MST chi nhánh 0312345678-001, địa chỉ quận 3',
      'Số tài khoản 1903 4567 8901 tại Techcombank chi nhánh Sài Gòn',
      'STK: 0123456789012 - Ngân hàng Vietcombank',
      'Số CCCD của người đại diện: 079123456789',
      'Mã số BHXH 7912345678 của nhân viên Lan',
      'Mã số doanh nghiệp 0101234567 đăng ký lần đầu ngày 10/03/2019',
      'Số tài khoản nhận tiền: 9704 1234 5678 9012',
    ],
  },
  'quantity and size lists': {
    lines: [
      'Số lượng: 120 - 150 - 200 - 250 thùng',
      'Kích thước 60 x 40 x 25 cm, nặng 3,5 kg',
      'Tồn kho: 1.200 cái, đã đặt 800 cái, còn lại 400 cái',
      'Size S 12, M 30, L 25, XL 8',
      'Lô hàng 2026/12/05 gồm 3.000 chai và 1.500 lon',
      'Sản lượng tháng 11 đạt 12.500 sản phẩm, tăng 8,5%',
      'Mỗi pallet xếp 48 thùng, mỗi thùng 24 hộp',
      'Định mức vải 1,25 m, hao hụt 2,5%',
      'Cần 500 - 600 bộ trước ngày 20/12',
      'Đã giao 1.250 trên tổng số 2.000 sản phẩm',
    ],
    flagged: [
      'Số lượng: 120 - 150 - 200 - 250 thùng',
    ],
  },
  'room, floor and address numbers': {
    lines: [
      'Họp ở phòng 302 tầng 3 tòa nhà A',
      'Phòng 12.05 tầng 12, tòa Landmark',
      'Địa chỉ: 123/4/5 Nguyễn Trãi, phường 7, quận 5',
      'Số 45 ngõ 12 đường Láng, Đống Đa, Hà Nội',
      'Kho B2.03 khu công nghiệp Tân Bình',
      'Căn hộ A-15.08 dự án Sunrise',
      'Lô C12, đường số 7, KCN Long Hậu',
      'Văn phòng tại tầng 5, 28 Lê Lợi, quận 1',
      'Bàn số 12 dành cho 8 khách lúc 19.30',
      'Gặp nhau ở cổng số 2, bãi xe B1',
    ],
    flagged: [
    ],
  },
  'versions, files and tickets': {
    lines: [
      'Phiên bản v2.3.1 phát hành ngày 10/12',
      'Cập nhật lên 3.12.0 trước thứ sáu',
      'Tệp bao-cao-thang-11.v2.xlsx đã được gửi',
      'Xem ticket #8945 và PR 9001 liên quan',
      'Build 2026.12.05.1 chạy ổn trên môi trường thử',
      'Lỗi ở module 4.2.1, dòng 1250 của file kho.ts',
      'Tên tệp: Bang_gia_2026.12.xlsx (2,4 MB)',
      'Node 22.11.0 và pnpm 9.15.0 là bản yêu cầu',
      'Ảnh scan_00123.pdf gồm 14 trang',
      'Mẫu hợp đồng bản 1.0 ngày 2026.11.20',
    ],
    flagged: [
      'Build 2026.12.05.1 chạy ổn trên môi trường thử',
    ],
  },
  'money in sentences and tables': {
    lines: [
      'Doanh thu tháng 11: 1.250.000.000 đ, lợi nhuận 210.500.000 đ',
      'Đơn giá 85.000 đ x 120 = 10.200.000 đ',
      'Tổng cộng | 12.400.000 | 1.240.000 | 13.640.000',
      'Chi phí vận chuyển 350.000đ, phí lắp đặt 1.200.000đ',
      'Khách đặt cọc 30.000.000 VND, còn lại 70.000.000 VND',
      'Giá niêm yết 2.490.000 đồng, giảm còn 1.990.000 đồng',
      'Lương cơ bản 12.000.000, phụ cấp 1.500.000, thưởng 3.000.000',
      'Thu 45.000.000, chi 38.250.000, còn 6.750.000',
      'Ngân sách quý 4 là 2,5 tỷ đồng, đã dùng 1,8 tỷ',
      'Công nợ phải thu 987.654.321 đ quá hạn 30 ngày',
    ],
    flagged: [
      'Doanh thu tháng 11: 1.250.000.000 đ, lợi nhuận 210.500.000 đ',
      'Công nợ phải thu 987.654.321 đ quá hạn 30 ngày',
    ],
  },
  'lists of codes and SKUs': {
    lines: [
      'Mã hàng: SP001, SP002, SP003, SP004',
      'Các mã lỗi 404, 500, 502 xuất hiện nhiều nhất',
      'SKU 8934567890123 thuộc nhóm đồ uống',
      'Mã vạch 8935001234567 quét không được',
      'Danh sách lô: L2026-01, L2026-02, L2026-03',
      'Mã giảm giá TET2027 áp dụng đến 31/01',
      'Các mã: 1001 1002 1003 1004 1005',
      'Serial SN20261205001 bảo hành 24 tháng',
      'Mã vận đơn GHN1234567890 đang giao',
      'Mã phiếu: 2026-12-0045, 2026-12-0046',
    ],
    flagged: [
      'SKU 8934567890123 thuộc nhóm đồ uống',
      'Mã vạch 8935001234567 quét không được',
      'Các mã: 1001 1002 1003 1004 1005',
      'Serial SN20261205001 bảo hành 24 tháng',
      'Mã vận đơn GHN1234567890 đang giao',
      'Mã phiếu: 2026-12-0045, 2026-12-0046',
    ],
  },
  'dates, times and periods': {
    lines: [
      'Họp lúc 14.30 ngày 15.12.2026 tại phòng 302',
      'Hạn nộp 20/12/2026, gia hạn đến 31.12.2026',
      'Giai đoạn 2024-2026 doanh thu tăng đều',
      'Ca làm 08:00 - 17:30, nghỉ trưa 12.00-13.00',
      'Kỳ báo cáo từ 01/11/2026 đến 30/11/2026',
      'Quý 4/2026 kết thúc ngày 31 tháng 12',
      'Lịch giao hàng 9.30, 11.00 và 15.45 mỗi ngày',
      'Sinh nhật khách hàng 12-05-1988 cần chăm sóc',
      'Hợp đồng có hiệu lực từ 2026.12.01 đến 2027.11.30',
      'Cuộc họp kéo dài 1.5 giờ, bắt đầu 9h30',
    ],
    flagged: [
      'Ca làm 08:00 - 17:30, nghỉ trưa 12.00-13.00',
    ],
  },
  'percentages, scores and measures': {
    lines: [
      'Tỷ lệ hoàn thành 87,5% so với kế hoạch 90%',
      'Điểm đánh giá 4,8/5 từ 1.250 lượt',
      'Biên lợi nhuận gộp 32.5%, tăng 1.2 điểm',
      'Nhiệt độ kho 18-22 độ C, độ ẩm 60%',
      'Tăng trưởng 12,3% so với cùng kỳ năm 2025',
      'Chiết khấu 5% cho đơn trên 10.000.000 đ',
      'Tồn kho an toàn 15%, vòng quay 4,2 lần',
      'Công suất 3.500 kWh/tháng, giá 2.150 đ/kWh',
      'KPI doanh số 120% mục tiêu, 3 người vượt 150%',
      'Khoảng cách 12,5 km, mất khoảng 45 phút',
    ],
    flagged: [
    ],
  },
  'meeting and task notes': {
    lines: [
      'Quyết định: duyệt ngân sách 250.000.000 đ cho chiến dịch tháng 1',
      'Việc cần làm: gửi báo giá BG-202612-0034 trước thứ năm',
      'Anh Nam phụ trách kho, chị Lan phụ trách kế toán',
      'Chốt lịch giao 200 thùng vào ngày 18/12, kho Bình Dương',
      'Nhắc: thanh toán hóa đơn 0001234 hạn 25/12',
      'Rủi ro: nhà cung cấp trễ 7 ngày, ảnh hưởng 3 đơn',
      'Đề xuất tăng giá 8% từ 01/01/2027',
      'Hai bên thống nhất thanh toán 3 đợt: 30%, 40%, 30%',
      'Cần xin phê duyệt trước 17.00 hôm nay',
      'Tổng kết: đạt 12/15 mục tiêu, còn 3 mục tiêu',
    ],
    flagged: [
      'Việc cần làm: gửi báo giá BG-202612-0034 trước thứ năm',
    ],
  },
};

// Lines that do hold a way to reach a person: the corpus measure is only worth reading while these are still found.
const REACHABLE: readonly string[] = [
  'Gọi anh Nam số 0912 345 678',
  'Liên hệ hotline 1900 1234 để được hỗ trợ',
  'Zalo 0987.654.321',
  'Email ketoan@example.com',
  'Xem https://example.com/bao-gia',
  'Truy cập www.example.vn',
  'Gửi về evil.example.com nhé',
  'SĐT: +84 912 345 678',
];

describe('holdsContactDetail on ordinary business text (false-positive corpus)', () => {
  it('still finds the lines that hold a way to reach a person', () => {
    for (const line of REACHABLE) expect(holdsContactDetail(line), line).toBe(true);
  });

  for (const [name, group] of Object.entries(CORPUS)) {
    it(`flags exactly the known lines of the group "${name}"`, () => {
      expect(group.lines.length).toBe(10);
      expect(group.lines.filter((line) => holdsContactDetail(line))).toEqual(group.flagged);
    });
  }

  it('measures the false-positive rate of the whole corpus', () => {
    const all = Object.values(CORPUS).flatMap((group) => group.lines);
    expect(all.length).toBe(100);
    // Measured on dev when this test was written. A lower number is progress, a higher one is a regression of the rule on ordinary text.
    expect(all.filter((line) => holdsContactDetail(line)).length).toBe(22);
  });
});
