// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese copy of the Ludy Tài chính page (/ke-toan). accounting-en.ts mirrors this shape.
// Company names, amounts and document numbers are example data (Gạo Sạch Mekong).
import type { AppPageCopy } from './app-page';
import { N } from './roster';

type Tone = 'ok' | 'warn' | 'accent' | 'neutral';

export const accountingVi = {
  appName: 'Ludy Tài chính',
  meta: {
    title: 'Ludy Tài chính: hóa đơn vào, bút toán đề xuất sẵn, bạn duyệt mới ghi sổ',
    description:
      'Ludy Tài chính đọc hóa đơn điện tử, kiểm số bằng quy tắc cố định, đề xuất bút toán Thông tư 133, theo dõi thuế GTGT, khóa sổ theo tháng và xuất Excel MISA SME.',
  },
  ogTitle: 'Hóa đơn vào, bút toán đề xuất sẵn. Bạn duyệt mới ghi sổ.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Hóa đơn vào, bút toán sẵn sàng. Bạn duyệt mới ghi sổ.',
    lead: 'Đọc hóa đơn điện tử, kiểm số bằng quy tắc cố định và đề xuất bút toán Thông tư 133. Chỉ ghi sổ khi bạn xác nhận mã hai lớp.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Dùng ngay trên Ludy Cloud không cần cài đặt, hoặc tự host mã nguồn mở AGPL-3.0.',
  },
  how: {
    title: 'Bốn bước từ hóa đơn đến sổ cái',
    lead: 'Chạy ngay với mặc định SME, kể cả khi tắt AI.',
    steps: [
      { name: 'Nhận chứng từ', body: `Tải file XML, PDF, ảnh, ZIP hoặc chuyển tiếp email hóa đơn. ${N.finance} hỗ trợ đọc PDF và ảnh.`, outcome: 'Đã nhận', tone: 'neutral' },
      { name: 'Kiểm tra số liệu', body: 'Quy tắc cố định đối chiếu tổng tiền, thuế GTGT, mã số thuế và hóa đơn trùng. Lệch tiền sẽ chặn duyệt.', outcome: 'Đạt hoặc giữ lại', tone: 'ok' },
      { name: 'Đề xuất bút toán', body: 'Bút toán Thông tư 133 vào mục Chờ duyệt kèm lý do chọn tài khoản, nhớ theo từng nhà cung cấp.', outcome: 'Chưa ghi sổ', tone: 'accent' },
      { name: 'Duyệt ghi sổ', body: 'Xem lại, chỉnh tài khoản nếu cần rồi xác nhận mã hai lớp. Bút toán vào sổ và lưu nhật ký kiểm toán.', outcome: 'Đã ghi sổ', tone: 'ok' },
    ],
  },
  groups: {
    title: 'Việc Ludy Tài chính làm hôm nay',
    lead: 'Đủ quy trình kế toán SME: chứng từ, mua bán, thu chi, sao kê, thuế GTGT và khóa sổ cuối kỳ.',
    items: [
      {
        id: 'nhan-va-kiem-tra',
        title: 'Chứng từ: nhận nhanh và kiểm tra chặt',
        lead: 'Hóa đơn vào từ tải file hoặc email chuyển tiếp, kiểm số tự động bằng quy tắc cố định trước khi duyệt.',
        points: [
          'Đọc trực tiếp hóa đơn XML theo chuẩn cơ quan thuế không cần AI; hỗ trợ đọc PDF và ảnh chụp',
          'Tải từng file, cả file ZIP hoặc chuyển tiếp vào địa chỉ email nhận hóa đơn riêng của công ty',
          'Kiểm tổng dòng, thuế GTGT, chữ ký số, mã cơ quan thuế và hóa đơn trùng; chặn duyệt ngay khi lệch tiền',
        ],
      },
      {
        id: 'ghi-so',
        title: 'Bán hàng, Mua hàng và ghi sổ có kiểm soát',
        lead: 'Quản lý khách hàng, nhà cung cấp, hàng hóa, công nợ và bút toán Thông tư 133 trên một sổ cái thống nhất.',
        points: [
          'Duyệt bút toán bằng mã xác thực hai lớp; lưu nhật ký thay đổi đầy đủ, không thể sửa xóa ngầm',
          'Nhớ tài khoản theo nhà cung cấp và mặt hàng; soạn sẵn email nhắc công nợ quá hạn để bạn duyệt gửi',
          'Xử lý hóa đơn thay thế, điều chỉnh nối với bản gốc; theo dõi tồn kho bình quân gia quyền theo kỳ',
        ],
      },
      {
        id: 'thue',
        title: 'Thuế GTGT, lịch thuế và đối chiếu chứng từ',
        lead: 'Tổng hợp thuế GTGT đầu vào, đầu ra từ sổ, chỉ ra số hóa đơn bị hở và nhắc hạn nộp thuế theo kỳ.',
        points: [
          'Tính thuế GTGT theo tháng hoặc quý và xuất tệp XML tờ khai 01/GTGT từ số liệu đã ghi sổ',
          'Phát hiện số hóa đơn bán ra bị hở trong dãy trước kỳ kê khai để kiểm tra kịp thời',
          'Lịch thuế theo từng công ty và đối chiếu danh sách hóa đơn cổng thuế, soạn thư xin hóa đơn thiếu',
        ],
      },
      {
        id: 'so-sach',
        title: 'Sổ sách, sao kê ngân hàng, khóa sổ và xuất file',
        lead: 'Nhật ký chung, sổ cái, thu chi, tài sản cố định, khấu hao và khóa sổ từng tháng trên cùng một nguồn dữ liệu.',
        points: [
          'Nhập sao kê ngân hàng từ Excel hoặc CSV, theo dõi thu chi, tài sản cố định và số dư đầu kỳ',
          'Khóa sổ theo tháng, kết chuyển cuối năm sang 911 và 4212 bằng mã hai lớp, tạo gói lưu trữ năm tài chính',
          'Xuất sổ nhật ký, sổ cái, báo cáo nháp B01-DNN, B02-DNN và bảng Excel theo mẫu nhập liệu MISA SME',
        ],
      },
    ],
  },
  soon: {
    title: 'Sắp ra mắt',
    lead: 'Các kết nối tự động trực tiếp với bên thứ ba đang được hoàn thiện.',
    label: 'Sắp ra mắt',
    items: [
      { title: 'Đồng bộ hóa đơn trực tiếp từ cổng thuế', body: 'Hôm nay bạn tải file Excel từ cổng thuế lên để Ludy đối chiếu nhanh với sổ sách.' },
      { title: 'Kết nối sao kê ngân hàng tự động', body: 'Hôm nay bạn nhập sao kê từ file Excel, CSV hoặc chuyển tiếp email.' },
      { title: 'Phát hành hóa đơn điện tử trực tiếp', body: 'Hôm nay bạn lập nháp và quản lý hóa đơn bán ra trong Ludy Tài chính.' },
    ],
  },
  coworker: {
    title: `${N.finance} làm gì trong Ludy Tài chính`,
    lead: `${N.finance} là đồng nghiệp AI phụ trách tài chính dưới sự điều phối của ${N.gm}. Mọi lõi kế toán vẫn chạy bình thường khi tắt AI.`,
    doesTitle: `${N.finance} làm`,
    does: [
      'Đọc PDF và ảnh chụp hóa đơn thành số liệu có cấu trúc',
      'Đưa kết quả vào mục Chờ duyệt, gắn nhãn rõ nguồn AI để bạn kiểm tra',
      'Tuân thủ ngân sách AI tháng và dừng ngay khi bạn bấm Dừng AI',
    ],
    doesNotTitle: `${N.finance} không làm`,
    doesNot: [
      'Không tự ghi sổ và không duyệt bút toán thay người',
      'Không quyết định số liệu đúng sai: quy tắc cố định luôn kiểm tra',
      'Không tự đoán tài khoản cho dòng chưa phân loại',
    ],
  },
  audience: {
    title: 'Ludy Tài chính dành cho ai',
    lead: 'Một bộ sổ sách rõ ràng cho chủ doanh nghiệp, kế toán và đội kỹ thuật.',
    items: [
      {
        title: 'Chủ doanh nghiệp nhỏ',
        body: 'Không cần rành kế toán. Tải ảnh hóa đơn hoặc chuyển tiếp email, xem kiểm tra và bấm duyệt trong vài giây.',
      },
      {
        title: 'Kế toán và dịch vụ kế toán',
        body: 'Duyệt chứng từ nhanh bằng bàn phím, quản lý nhiều pháp nhân, lịch thuế riêng và xuất Excel mẫu MISA SME.',
      },
      {
        title: 'Đội tự cài đặt',
        body: 'Mã nguồn mở AGPL-3.0 chạy gọn bằng Docker Compose, dữ liệu nằm hoàn toàn trên máy chủ của bạn.',
      },
    ],
  },
  faq: {
    title: 'Câu hỏi về Ludy Tài chính',
    items: [
      {
        q: 'Không rành kế toán có dùng được không?',
        a: 'Được. Ludy giải thích rõ vì sao chọn tài khoản và chỉ ra dòng thiếu thông tin. Bạn có thể mời kế toán vào xem chung hoặc xuất Excel.',
      },
      {
        q: 'Ludy có tự nộp tờ khai thuế thay tôi không?',
        a: 'Không. Ludy tổng hợp số liệu và xuất tệp XML tờ khai 01/GTGT để bạn rà soát và nộp trên cổng thuế.',
      },
      {
        q: 'Tính lương và nhân sự nằm ở đâu?',
        a: 'Hồ sơ nhân viên, chấm công và bảng lương nằm ở ứng dụng Ludy Nhân sự (/nhan-su), tách riêng quyền xem lương cá nhân và chỉ gửi bút toán tổng hợp sang kế toán.',
      },
      {
        q: 'Xuất dữ liệu sang MISA SME thế nào?',
        a: 'Ludy xuất file Excel theo mẫu nhập liệu MISA SME cho mua hàng, bán hàng, thu chi để kế toán nhập nhanh vào MISA.',
      },
      {
        q: 'Dữ liệu kế toán của tôi nằm ở đâu?',
        a: 'Mỗi công ty tách biệt dữ liệu hoàn toàn. Bạn luôn xuất được sổ nhật ký, sổ cái, file Excel và chứng từ gốc bất cứ lúc nào.',
      },
    ],
  },
  cta: {
    title: 'Dùng thử Ludy Tài chính với chứng từ thực tế',
    body: 'Tạo tài khoản Ludy Cloud dùng thử miễn phí trong 1 phút, hoặc tự host mã nguồn mở bằng Docker Compose.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Xem cách tự host',
  },
  fragments: {
    sample: 'Dữ liệu mẫu',
    hero: {
      label: 'Tổng quan tài chính và một hóa đơn mua vào được đọc, kiểm tra, đề xuất bút toán',
      invoiceTitle: 'Hóa đơn đã đọc',
      checksTitle: 'Kiểm tra bằng quy tắc',
      entryTitle: 'Bút toán đề xuất, TT133',
      proposal: 'Đề xuất',
      learned: 'Theo quy tắc đã học: cùng mặt hàng của nhà cung cấp này',
      approveNote: 'Nhập mã hai lớp để ghi sổ',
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
      ruleTitle: 'Quy tắc đã học',
      ruleHead: ['Nhà cung cấp', 'Mặt hàng', 'Tài khoản'],
      rule: { party: 'Bao Bì Phú Thịnh', item: 'Thùng carton 5 lớp', account: '152', by: 'Chị Lan duyệt lúc 16:05 ngày 14/10/2026' },
      unclassifiedTitle: 'Dòng chưa phân loại',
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
        { name: 'Kết chuyển sang 911 và 4212', state: 'Đã duyệt bằng mã hai lớp', tone: 'ok' as Tone },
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
