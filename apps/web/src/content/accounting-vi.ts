// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese copy of the Ludy Finance page (/ke-toan). accounting-en.ts mirrors this shape.
// Company names, amounts and document numbers are example data (Gạo Sạch Mekong).
import type { AppPageCopy } from './app-page';
import { N } from './roster';

type Tone = 'ok' | 'warn' | 'accent' | 'neutral';

export const accountingVi = {
  appName: 'Ludy Finance',
  meta: {
    title: 'Ludy Finance: hóa đơn vào là có sẵn bút toán, bạn duyệt mới ghi sổ',
    description:
      'Ludy Finance đọc hóa đơn điện tử, tự đối chiếu tiền hàng và thuế GTGT, gợi ý bút toán Thông tư 133, khóa sổ từng tháng và xuất file Excel nhập thẳng MISA SME.',
  },
  ogTitle: 'Hóa đơn về là có sẵn bút toán. Chỉ ghi sổ khi bạn duyệt.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Hóa đơn về là có sẵn sổ sách. Chỉ ghi sổ khi bạn duyệt.',
    lead: 'Nhận hóa đơn điện tử XML, PDF hay ảnh chụp, tự đối chiếu tiền hàng và thuế GTGT rồi gợi ý bút toán Thông tư 133. Không gì vào sổ nếu chưa có bạn bấm duyệt.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Mở tài khoản Ludy Cloud dùng ngay, hoặc tự cài mã nguồn mở AGPL-3.0 trên máy chủ riêng.',
  },
  how: {
    title: 'Từ lúc nhận hóa đơn đến khi lên sổ cái',
    lead: 'Dùng ngay theo chuẩn SME Việt Nam, không bật AI vẫn đủ trọn nghiệp vụ kế toán.',
    steps: [
      { name: 'Nhận hóa đơn', body: `Tải file XML, PDF, ảnh, ZIP hoặc chuyển tiếp email hóa đơn. ${N.finance} hỗ trợ bóc tách PDF và ảnh chụp.`, outcome: 'Đã tiếp nhận', tone: 'neutral' },
      { name: 'Đối chiếu số liệu', body: 'Phần mềm tự kiểm tổng tiền, thuế GTGT, mã số thuế và hóa đơn trùng. Lệch tiền sẽ bị giữ lại ngay.', outcome: 'Đạt hoặc giữ lại', tone: 'ok' },
      { name: 'Lên sẵn bút toán', body: 'Bút toán Thông tư 133 vào mục Chờ duyệt kèm lý do chọn tài khoản, tự nhớ theo từng nhà cung cấp.', outcome: 'Chờ bạn duyệt', tone: 'accent' },
      { name: 'Duyệt để ghi sổ', body: 'Xem lại, chỉnh tài khoản nếu cần rồi bấm duyệt. Bút toán vào sổ cái và lưu đủ vết kiểm toán.', outcome: 'Đã vào sổ', tone: 'ok' },
    ],
  },
  groups: {
    title: 'Mọi đầu việc kế toán SME trên một màn hình',
    lead: 'Từ chứng từ đầu vào, mua bán, thu chi, sao kê ngân hàng đến kê khai thuế GTGT và khóa sổ cuối kỳ.',
    items: [
      {
        id: 'nhan-va-kiem-tra',
        title: 'Gom hóa đơn nhanh, chặn sai sót từ đầu vào',
        lead: 'Hóa đơn vào qua tải file hoặc email riêng của công ty, tự đối chiếu số liệu trước khi lên danh sách chờ duyệt.',
        points: [
          'Đọc thẳng hóa đơn XML theo chuẩn cơ quan thuế mà không cần AI; hỗ trợ bóc tách PDF và ảnh chụp',
          'Tải từng tệp, cả gói ZIP hoặc chuyển tiếp vào hộp thư nhận hóa đơn riêng của doanh nghiệp',
          'Tự đối chiếu tổng dòng, thuế GTGT, chữ ký số, mã cơ quan thuế và hóa đơn trùng; chặn duyệt khi lệch tiền',
        ],
      },
      {
        id: 'ghi-so',
        title: 'Mua hàng, bán hàng và ghi sổ rõ ràng',
        lead: 'Quản lý khách hàng, nhà cung cấp, hàng hóa, công nợ và sổ cái Thông tư 133 trên cùng một hệ thống.',
        points: [
          'Chỉ người có thẩm quyền mới bấm duyệt ghi sổ; lưu vết mọi thay đổi, không sửa xóa ngầm',
          'Tự nhớ tài khoản theo nhà cung cấp và mặt hàng; soạn sẵn email nhắc nợ quá hạn để bạn duyệt gửi',
          'Hóa đơn thay thế, điều chỉnh tự nối với bản gốc; theo dõi tồn kho bình quân gia quyền theo kỳ',
        ],
      },
      {
        id: 'thue',
        title: 'Thuế GTGT, lịch thuế và dò hóa đơn thiếu',
        lead: 'Tổng hợp thuế GTGT đầu vào, đầu ra từ sổ, báo ngay số hóa đơn bán ra bị hở và nhắc hạn nộp thuế.',
        points: [
          'Tính thuế GTGT theo tháng hoặc quý và xuất tệp XML tờ khai 01/GTGT trực tiếp từ sổ đã ghi',
          'Báo sớm số hóa đơn bán ra bị nhảy cóc trong dãy để rà trước ngày nộp tờ khai',
          'Lịch thuế riêng từng công ty, đối chiếu danh sách hóa đơn cổng thuế và soạn thư xin hóa đơn còn thiếu',
        ],
      },
      {
        id: 'so-sach',
        title: 'Sổ sách, sao kê ngân hàng, khóa sổ và xuất Excel',
        lead: 'Nhật ký chung, sổ cái, thu chi, tài sản cố định, khấu hao và khóa sổ từng tháng trên cùng dữ liệu.',
        points: [
          'Nhập sao kê ngân hàng từ Excel hoặc CSV, quản lý thu chi, tài sản cố định và số dư đầu kỳ',
          'Khóa sổ từng tháng, kết chuyển cuối năm sang 911 và 4212 khi bạn xác nhận, đóng gói hồ sơ năm tài chính',
          'Xuất sổ nhật ký, sổ cái, báo cáo nháp B01-DNN, B02-DNN và file Excel theo mẫu nhập liệu MISA SME',
        ],
      },
    ],
  },
  soon: {
    title: 'Đang hoàn thiện tiếp',
    lead: 'Các kết nối tự động trực tiếp với cổng thuế và ngân hàng đang được hoàn thiện.',
    label: 'Sắp ra mắt',
    items: [
      { title: 'Đồng bộ hóa đơn trực tiếp từ cổng thuế', body: 'Hiện tại bạn tải file Excel từ cổng thuế lên để Ludy đối chiếu nhanh với sổ sách.' },
      { title: 'Kết nối sao kê ngân hàng tự động', body: 'Hiện tại bạn nhập sao kê từ file Excel, CSV hoặc chuyển tiếp email ngân hàng.' },
      { title: 'Phát hành hóa đơn điện tử trực tiếp', body: 'Hiện tại bạn lập nháp và quản lý hóa đơn bán ra ngay trong Ludy Finance.' },
    ],
  },
  coworker: {
    title: `${N.finance} phụ giúp gì cho bộ phận kế toán`,
    lead: `${N.finance} là đồng nghiệp AI phụ trách tài chính dưới sự điều phối của ${N.gm}. Tắt AI, toàn bộ sổ sách và kê khai vẫn chạy bình thường.`,
    doesTitle: `${N.finance} đảm nhận`,
    does: [
      'Đọc PDF và ảnh chụp hóa đơn thành các dòng hàng, thuế suất và số tiền rõ ràng',
      'Đưa kết quả vào mục Chờ duyệt, gắn nhãn rõ nguồn AI để kế toán rà lại',
      'Chạy đúng hạn mức ngân sách AI tháng và dừng ngay khi bạn tắt AI',
    ],
    doesNotTitle: `${N.finance} không được làm`,
    doesNot: [
      'Không tự ghi sổ và không bấm duyệt bút toán thay người có thẩm quyền',
      'Không tự phán số liệu đúng sai: mọi phép cộng và thuế đều do phần mềm tự kiểm',
      'Không tự đoán tài khoản cho những dòng hàng chưa từng hạch toán',
    ],
  },
  audience: {
    title: 'Ai dùng Ludy Finance hiệu quả nhất',
    lead: 'Gọn mắt cho chủ doanh nghiệp, đủ sâu cho kế toán và dễ kiểm soát cho đội kỹ thuật.',
    items: [
      {
        title: 'Chủ doanh nghiệp nhỏ & OPC',
        body: 'Không cần rành định khoản. Tải ảnh hóa đơn hoặc chuyển tiếp email, xem báo cáo kiểm tra rồi bấm duyệt.',
      },
      {
        title: 'Kế toán nội bộ & kế toán dịch vụ',
        body: 'Duyệt chứng từ nhanh bằng phím tắt, tách sổ nhiều công ty, lịch thuế riêng và xuất Excel mẫu MISA SME.',
      },
      {
        title: 'Đội ngũ muốn tự lưu dữ liệu',
        body: 'Mã nguồn mở AGPL-3.0 chạy gọn bằng Docker Compose, sổ sách và chứng từ nằm trọn trên máy chủ của bạn.',
      },
    ],
  },
  faq: {
    title: 'Giải đáp nhanh về Ludy Finance',
    items: [
      {
        q: 'Không rành kế toán có tự dùng được không?',
        a: 'Được. Ludy giải thích rõ vì sao gợi ý tài khoản đó và chỉ thẳng chỗ còn thiếu thông tin. Bạn có thể mời kế toán vào xem chung hoặc xuất Excel.',
      },
      {
        q: 'Ludy có tự nộp tờ khai thuế thay công ty không?',
        a: 'Không. Ludy tổng hợp số liệu đã duyệt và xuất tệp XML tờ khai 01/GTGT để bạn kiểm tra lại rồi nộp lên cổng thuế.',
      },
      {
        q: 'Bảng lương và hồ sơ nhân viên nằm ở đâu?',
        a: 'Hồ sơ nhân sự, chấm công và bảng lương nháp nằm riêng ở Ludy HRM (/nhan-su), giữ kín lương cá nhân; việc chuyển bút toán tổng hợp sang Ludy Finance sẽ mở khi chốt kỳ lương chính thức ra mắt.',
      },
      {
        q: 'Đẩy dữ liệu sang MISA SME có tiện không?',
        a: 'Có. Ludy xuất sẵn file Excel đúng mẫu nhập liệu MISA SME cho mua hàng, bán hàng, thu chi để kế toán nhập vào MISA trong vài bước.',
      },
      {
        q: 'Duyệt bút toán có cần xác thực bảo mật không?',
        a: 'Có. Xác thực hai lớp (2FA) bảo vệ thao tác duyệt ghi sổ và mở khóa kỳ kế toán đã khóa. Riêng thao tác khóa kỳ do chủ sở hữu hoặc quản trị viên thực hiện, không yêu cầu nhập lại mã 2FA và được lưu trong nhật ký kiểm toán.',
      },
    ],
  },
  cta: {
    title: 'Thử Ludy Finance ngay trên hóa đơn của công ty bạn',
    body: 'Tạo tài khoản Ludy Cloud dùng thử miễn phí trong 1 phút, hoặc tự cài mã nguồn mở bằng Docker Compose.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Xem cách tự host',
  },
  fragments: {
    sample: 'Dữ liệu mẫu',
    hero: {
      label: 'Tổng quan tài chính và một hóa đơn mua vào được đọc, đối chiếu và gợi ý bút toán',
      invoiceTitle: 'Hóa đơn đã đọc',
      checksTitle: 'Kiểm tra tự động',
      entryTitle: 'Bút toán gợi ý, TT133',
      proposal: 'Đề xuất',
      learned: 'Theo thói quen đã học: cùng mặt hàng của nhà cung cấp này',
      approveNote: 'Xác nhận duyệt để ghi sổ',
    },
    intake: {
      title: 'Chứng từ chờ duyệt',
      sub: 'Gạo Sạch Mekong',
      sourcesLabel: 'Chứng từ vào bằng',
      sources: [
        { label: 'Tải lên', body: 'XML, PDF, ảnh hoặc file ZIP' },
        { label: 'Email hóa đơn', body: 'Chuyển tiếp tới địa chỉ nhận riêng của công ty' },
      ],
      held: {
        party: 'Hợp tác xã Tân Hồng',
        sub: 'Phiếu mua gạo nguyên liệu',
        amount: '148.500.000 ₫',
        state: 'Giữ lại, chưa duyệt được',
        failed: 'Tổng các dòng không khớp tổng tiền hàng',
        passed: 'Đạt: bảng thuế GTGT, mã số thuế, không trùng',
      },
    },
    posting: {
      ruleTitle: 'Tài khoản đã nhớ',
      ruleHead: ['Nhà cung cấp', 'Mặt hàng', 'Tài khoản'],
      rule: { party: 'Bao Bì Phú Thịnh', item: 'Thùng carton 5 lớp', account: '152', by: 'Chị Lan duyệt lúc 16:05 ngày 14/10/2026' },
      unclassifiedTitle: 'Dòng chưa chọn tài khoản',
      unclassified: { item: 'Phí dịch vụ khác', amount: '1.200.000', state: 'Chọn tài khoản trước khi ghi sổ' },
      replaceTitle: 'Hóa đơn thay thế',
      replaceFrom: { name: 'HĐ 00001284', state: 'Đã hủy, bút toán được đảo' },
      replaceTo: { name: 'HĐ 00001301', state: 'Thay thế HĐ 00001284' },
    },
    tax: {
      calendarTitle: 'Lịch thuế',
      calendarSub: 'Gạo Sạch Mekong',
      calendar: [
        { name: 'Tạm nộp thuế TNDN quý III/2026', due: '30/10/2026', note: '', state: 'Sắp đến hạn', tone: 'warn' as Tone },
        { name: 'Tờ khai thuế GTGT quý III/2026', due: '02/11/2026', note: '31/10 là thứ Bảy', state: 'Chưa đánh dấu', tone: 'neutral' as Tone },
        { name: 'Tờ khai thuế GTGT quý II/2026', due: '31/07/2026', note: '', state: 'Đã nộp', tone: 'ok' as Tone },
      ],
      dueLabel: 'Hạn',
      calendarNote: 'Nhắc hạn nộp thuế tự động theo kỳ kê khai của từng công ty.',
      returnTitle: 'Tờ khai 01/GTGT quý IV/2026',
      returnFile: 'Xuất tệp XML tờ khai',
      returnNote: 'Tự điền các chỉ tiêu tính từ sổ để bạn rà soát và nộp.',
      mailTitle: 'Thư xin hóa đơn còn thiếu',
      mailSub: 'Soạn từ danh sách cổng thuế bạn tải lên',
      mailSubject: 'Hóa đơn mua vào tháng 9/2026 còn thiếu',
      mailBody: 'Danh sách đối chiếu có 2 hóa đơn mua vào chưa có trong sổ. Anh chị gửi giúp bản hóa đơn:',
      mailRows: [
        ['Công ty CP Bao Bì Phú Thịnh, HĐ 00001297', '4.320.000 ₫'],
        ['EVN, hóa đơn điện tháng 9', '1.946.780 ₫'],
      ],
    },
    books: {
      closeTitle: 'Cuối năm 2025',
      closeSub: 'Gạo Sạch Mekong',
      close: [
        { name: 'Kết chuyển sang 911 và 4212', state: 'Đã xác nhận duyệt', tone: 'ok' as Tone },
        { name: 'Khóa sổ đủ 12 tháng', state: 'Đã khóa', tone: 'ok' as Tone },
        { name: 'Gói lưu trữ năm tài chính', state: 'Kèm file chứng từ gốc', tone: 'neutral' as Tone },
      ],
      exportsTitle: 'Xuất file',
      exports: [
        { name: 'Mẫu nhập liệu MISA SME', body: 'Mua hàng, bán hàng, phiếu thu, phiếu chi', format: 'Excel' },
        { name: 'Sổ nhật ký chung, sổ cái', body: 'Theo kỳ và pháp nhân đang chọn', format: 'Excel' },
        { name: 'Tờ khai 01/GTGT', body: 'Tệp XML các chỉ tiêu tính từ sổ', format: 'XML' },
        { name: 'Tài sản cố định', body: 'Sổ tài sản và khấu hao tháng', format: 'Excel' },
      ],
      draftNote: 'Xuất báo cáo nháp B01-DNN và B02-DNN bất cứ lúc nào.',
    },
  },
} satisfies AppPageCopy & { fragments: object };

export type AccountingCopy = typeof accountingVi;
