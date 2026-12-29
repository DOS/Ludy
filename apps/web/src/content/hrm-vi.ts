// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese copy of the Ludy HRM page (/nhan-su). hrm-en.ts mirrors this shape.
// Company names, amounts and dates are example data (Gạo Sạch Mekong).
import type { AppPageCopy } from './app-page';
import { N } from './roster';

type Tone = 'ok' | 'warn' | 'accent' | 'neutral';

export const hrmVi = {
  appName: 'Ludy HRM',
  meta: {
    title: 'Ludy HRM: hồ sơ nhân viên, chấm công, bảng lương và tuyển dụng cho SME',
    description:
      'Ludy HRM gom hồ sơ mã hóa riêng từng nhân viên, hợp đồng lao động, chấm công, phép năm, tính lương nháp và tuyển dụng gọn cho doanh nghiệp nhỏ.',
  },
  ogTitle: 'Hồ sơ nhân viên, bảng công, tính lương và tuyển dụng trong một nơi.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Hồ sơ nhân sự, bảng công, tính lương nháp và tuyển dụng gọn cho SME.',
    lead: `Giữ kín lương từng người cho chủ doanh nghiệp, tính nháp lương, BHXH và thuế TNCN theo quy tắc đang chờ kế toán xác nhận, để ${N.finance} rà biến động trên mã ẩn danh.`,
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Mở tài khoản Ludy Cloud dùng ngay, hoặc tự cài mã nguồn mở AGPL-3.0 trên máy chủ riêng.',
  },
  how: {
    title: 'Từ hồ sơ nhân sự đến kỳ lương nháp cuối tháng',
    lead: 'Vừa vặn cho công ty 3 đến 30 người, tắt AI vẫn chạy trọn vẹn.',
    steps: [
      { name: 'Lưu hồ sơ & hợp đồng', body: 'Thêm nhân viên, người phụ thuộc và hợp đồng. CCCD, MST, BHXH và số tài khoản được mã hóa riêng.', outcome: 'Mã hóa từng người', tone: 'neutral' },
      { name: 'Nhập công & phép năm', body: 'Dán bảng công từ Excel hoặc tải CSV. Tự báo khi vượt trần 40 giờ tăng ca và cộng dồn phép năm.', outcome: 'Đã kiểm giờ công', tone: 'ok' },
      { name: 'Tính lương nháp & rà lệch', body: `Tính nháp BHXH, thuế TNCN, lương tháng 13 theo quy tắc cố định; ${N.finance} báo dòng biến động trên mã ẩn danh.`, outcome: 'Kỳ lương nháp', tone: 'accent' },
      { name: 'Xuất sổ lao động', body: 'Xuất Sổ quản lý lao động và báo cáo 01/PLI từ hồ sơ nhân sự. Chốt lương và chuyển sang Ludy Finance sắp ra mắt.', outcome: 'Kín lương cá nhân', tone: 'ok' },
    ],
  },
  groups: {
    title: 'Năm mảng nhân sự cốt lõi cho doanh nghiệp nhỏ',
    lead: 'Đủ việc từ lúc tuyển người mới, theo dõi công phép đến lúc tính nháp lương và xuất báo cáo lao động.',
    items: [
      {
        id: 'ho-so-va-hop-dong',
        title: 'Hồ sơ nhân viên mã hóa và hợp đồng lao động',
        lead: 'Quản lý nhân sự theo từng pháp nhân, khóa chặt giấy tờ tùy thân và tự nhắc hạn thử việc, hết hạn hợp đồng.',
        points: [
          'Mã hóa riêng từng người cho CCCD, mã số thuế, số BHXH và tài khoản ngân hàng; không lưu ảnh giấy tờ',
          'Quản lý phòng ban và lịch sử hợp đồng không thời hạn, có thời hạn, thử việc đúng luật lao động',
          'Tự nhắc hạn thử việc, hợp đồng sắp hết hạn và xuất Sổ quản lý lao động, báo cáo 01/PLI ra Excel hoặc JSON',
        ],
      },
      {
        id: 'cham-cong-va-phep-nam',
        title: 'Chấm công nhanh và sổ phép năm tự cộng dồn',
        lead: 'Nhập bảng công tháng trong vài giây bằng cách dán thẳng từ Excel và nối ngày nghỉ sang kỳ lương.',
        points: [
          'Dán bảng chấm công hoặc tải CSV, TSV để nhập nghỉ không lương, làm đêm và tăng ca có kiểm lỗi sẵn',
          'Cảnh báo ngay dòng vượt trần tăng ca 40 giờ/tháng theo Bộ luật Lao động khi rà kỳ lương nháp',
          'Sổ phép năm tự tính theo tháng làm việc, cộng thêm 1 ngày mỗi 5 năm thâm niên và đồng bộ một chạm',
        ],
      },
      {
        id: 'bang-luong-va-hach-toan',
        title: 'Bảng lương nháp, bảo hiểm, thuế và phân quyền kín lương',
        lead: 'Tính nháp trên quy tắc đang chờ kế toán xác nhận. Chủ doanh nghiệp xem chi tiết; khi tính năng chốt kỳ ra mắt, kế toán chỉ thấy tổng.',
        points: [
          'Tính nháp lương gộp, 5 quỹ BHXH/BHYT/BHTN, giảm trừ gia cảnh, thuế TNCN, lương tháng 13 và trợ cấp thôi việc',
          'Phân quyền kín lương cá nhân: chỉ chủ doanh nghiệp và quản trị viên mở được chi tiết lương từng người',
          'Rà soát kỳ lương nháp từng nhân viên; các bước cần kỳ đã duyệt như file ngân hàng và hạch toán nằm ở mục Sắp ra mắt',
        ],
      },
      {
        id: 'tuyen-dung-gon',
        title: 'Tuyển dụng gọn, bấm một chạm là thành nhân viên',
        lead: 'Theo dõi vị trí đang tuyển và ứng viên ngay trong Ludy, khỏi cần thêm phần mềm tuyển dụng rời.',
        points: [
          'Phễu 6 bước từ Ứng tuyển đến Đã nhận; thêm nhanh ứng viên mà không bắt buộc tạo vị trí trước',
          'Gợi ý giờ phỏng vấn còn trống và ghi lịch không để lộ họ tên hay số điện thoại ứng viên trên tiêu đề',
          'Bấm Nhận việc 1 chạm để mở ngay hồ sơ và hợp đồng; chủ công ty xóa sạch được dữ liệu ứng viên sau khi xong đợt tuyển',
        ],
      },
      {
        id: 'dong-nghiep-ai',
        title: `${N.finance} rà biến động trên dữ liệu đã ẩn danh`,
        lead: `${N.finance} chỉ đọc mã tạm và con số trong hạn mức AI, không bao giờ nhận tên thật hay CCCD nhân viên.`,
        points: [
          'Hệ thống đổi tên thành mã tạm (E1, E2, C1) và chặn tuyệt đối họ tên, CCCD, BHXH, số tài khoản trước khi gọi AI',
          'Báo ngay khoản lương lệch trên 20%, nhân sự mới nghỉ, tăng ca vượt trần và gợi ý câu hỏi phỏng vấn',
          'Tắt AI hoặc hết hạn mức tháng, toàn bộ tính lương nháp, chấm công, xuất sổ 01/PLI và tuyển dụng vẫn chạy đủ',
        ],
      },
    ],
  },
  soon: {
    title: 'Đang hoàn thiện tiếp',
    lead: 'Chốt kỳ lương chính thức, file chi lương, bảng kê từ kỳ đã duyệt và ký hợp đồng qua Ludy eSign đang hoàn thiện.',
    label: 'Sắp ra mắt',
    items: [
      { title: 'Chốt kỳ lương chính thức, file ngân hàng & hạch toán Finance', body: 'Mở khóa chốt lương (2FA) sau khi kế toán xác nhận quy tắc, xuất file chuyển khoản ngân hàng, mã VietQR chi lương và đẩy tổng chi phí sang Ludy Finance.' },
      { title: 'Bảng kê D02-LT, 05/KK-TNCN, 05/QTT-TNCN, XML thuế & phiếu lương', body: 'Xuất bảng kê BHXH/TNCN từ kỳ đã duyệt (D02-LT, 05/KK-TNCN, 05/QTT-TNCN), tạo XML HTKK và phát hành/gửi phiếu lương bảo mật qua email.' },
      { title: 'Ký hợp đồng lao động trực tiếp qua Ludy eSign', body: 'Gửi hợp đồng từ hồ sơ nhân sự sang Ludy eSign chỉ trong một chạm kèm nhắc hạn gia hạn.' },
    ],
  },
  coworker: {
    title: `${N.finance} hỗ trợ rà soát nhân sự và lương ra sao`,
    lead: `${N.finance} là đồng nghiệp AI tài chính do ${N.gm} điều phối. Toàn bộ phép tính lương và chấm công do phần mềm tự xử lý, tắt AI vẫn chạy đủ.`,
    doesTitle: `${N.finance} làm`,
    does: [
      'Gắn cờ khoản lương nháp biến động trên 20%, tăng ca vượt trần và giải thích dòng lương từ dữ liệu ẩn danh',
      'Rà hồ sơ còn thiếu, hạn thử việc và hợp đồng sắp hết hạn trước khi bạn xuất báo cáo 01/PLI',
      'Tóm tắt mức độ phù hợp của ứng viên và gợi ý câu hỏi phỏng vấn mà không đọc tên thật',
    ],
    doesNotTitle: `${N.finance} không làm`,
    doesNot: [
      'Không tự tính lương, bảo hiểm hay thuế TNCN: mọi công thức do phần mềm tính trực tiếp',
      'Không bao giờ nhận họ tên, CCCD, mã số thuế, số tài khoản ngân hàng hay địa chỉ nhà',
      'Không tự duyệt bảng lương, không xuất file ngân hàng và không tự loại ứng viên',
    ],
  },
  audience: {
    title: 'Doanh nghiệp nào nên dùng Ludy HRM',
    lead: 'Thiết kế vừa sức cho doanh nghiệp nhỏ cần quản lý nhân sự gọn gàng và giữ kín tuyệt đối bảng lương.',
    items: [
      {
        title: 'Chủ doanh nghiệp 3 đến 30 nhân sự',
        body: 'Quản lý hợp đồng, phép năm, kỳ lương nháp và tuyển dụng tại một nơi mà không lo lộ lương cá nhân.',
      },
      {
        title: 'Công ty có kế toán nội bộ hoặc dịch vụ',
        body: 'Chủ công ty giữ bảng lương nháp chi tiết ở Ludy HRM; khi tính năng chốt kỳ lương ra mắt, kế toán chỉ xem tổng chi phí theo bộ phận.',
      },
      {
        title: 'Đội ngũ tự cài đặt',
        body: 'Mã nguồn mở AGPL-3.0 chạy bằng Docker Compose, toàn bộ hồ sơ mã hóa nằm gọn trên máy chủ của bạn.',
      },
    ],
  },
  faq: {
    title: 'Câu hỏi thường gặp về Ludy HRM',
    items: [
      {
        q: 'Kế toán có xem được lương từng nhân viên không?',
        a: 'Không, trừ khi bạn cấp quyền chủ sở hữu hoặc quản trị viên. Khi tính năng chốt kỳ lương và hạch toán mở, kế toán cũng chỉ thấy tổng chi phí theo bộ phận trong Ludy Finance.',
      },
      {
        q: 'Hiện tôi dùng được những tính năng nào trong Ludy HRM?',
        a: 'Bạn dùng ngay hồ sơ mã hóa, hợp đồng, chấm công, sổ phép năm, tuyển dụng, xuất Sổ quản lý lao động, báo cáo 01/PLI và tính, rà kỳ lương nháp.',
      },
      {
        q: 'CCCD và tài khoản ngân hàng được bảo vệ thế nào?',
        a: 'Mỗi nhân viên có khóa mã hóa riêng cho CCCD, mã số thuế, BHXH và tài khoản ngân hàng. Mọi lượt mở xem đều lưu nhật ký kiểm toán.',
      },
      {
        q: 'Ludy có tự chuyển tiền lương hay tự nộp BHXH không?',
        a: 'Không. Ludy không tự chuyển tiền hay nộp tờ khai. Hiện bạn mới tính nháp và rà lương; file ngân hàng, mã VietQR chi lương và bảng kê D02-LT, 05/KK-TNCN, 05/QTT-TNCN sẽ mở khi ra mắt tính năng chốt kỳ lương.',
      },
      {
        q: 'Tắt AI thì Ludy HRM có chạy đầy đủ không?',
        a: `Có. Toàn bộ hồ sơ, chấm công, phép năm, tính lương nháp, xuất sổ và tuyển dụng chạy độc lập không cần AI. ${N.finance} hoàn toàn tùy chọn.`,
      },
    ],
  },
  cta: {
    title: 'Gom hồ sơ nhân sự và kỳ lương nháp gọn lại với Ludy HRM',
    body: 'Tạo tài khoản Ludy Cloud dùng thử miễn phí trong 1 phút, hoặc tự cài mã nguồn mở bằng Docker Compose.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Xem cách tự host',
  },
  fragments: {
    sample: 'Dữ liệu mẫu',
    hero: {
      label: 'Kỳ lương nháp tháng 10/2026 trong Ludy HRM kèm biểu đồ chi phí, kiểm tra tự động và mô phỏng hạch toán tách biệt',
      runTitle: 'Kỳ lương tháng 10/2026',
      runState: 'Bản nháp',
      roleBadge: 'Chỉ Chủ sở hữu & Quản trị viên',
      employeesCount: '12 nhân viên · 26 ngày công chuẩn',
      rows: [
        { name: 'Nguyễn Minh Đức', dept: 'Sản xuất · HĐ không thời hạn', gross: '18.500.000 ₫', net: '16.557.500 ₫', tag: 'Tăng ca 18h / 40h', tone: 'ok' as Tone },
        { name: 'Trần Thị Mai', dept: 'Bán hàng · HĐ 12 tháng', gross: '15.200.000 ₫', net: '13.604.000 ₫', tag: 'Phép còn 9 ngày', tone: 'neutral' as Tone },
        { name: 'Lê Hoàng Nam', dept: 'Quản lý · Thử việc 60 ngày', gross: '11.900.000 ₫', net: '10.710.000 ₫', tag: '85% lương cơ bản', tone: 'accent' as Tone },
      ],
      grossLabel: 'Tổng lương gộp',
      grossTotal: '186.400.000 ₫',
      netLabel: 'Tổng thực nhận',
      netTotal: '167.120.000 ₫',
      lyTitle: `${N.finance} rà biến động (ẩn danh)`,
      lyBadge: 'Đề xuất',
      lyNote: 'Mã E1 tăng ca tăng 24% so với tháng 09 nhưng vẫn dưới trần 40 giờ. Hợp đồng thử việc mã E3 còn 9 ngày.',
      privacyBadge: 'Không gửi tên thật, CCCD hay số tài khoản cho AI',
      handoffTitle: 'Hạch toán sang Ludy Finance (sắp ra mắt)',
      handoffSub: 'Minh họa bút toán tổng hợp khi tính năng chốt kỳ lương ra mắt',
      handoffLines: [
        ['Chi phí lương & bảo hiểm theo bộ phận', '222.748.000 ₫'],
        ['Phải trả lương (167,1 tr), BHXH & thuế (55,6 tr)', '222.748.000 ₫'],
      ],
      gateNote: 'Khi tính năng chốt kỳ lương ra mắt, kế toán chỉ thấy tổng bộ phận, không lộ lương cá nhân',
    },
    records: {
      title: 'Hồ sơ mã hóa riêng & theo dõi hợp đồng',
      sub: 'Gạo Sạch Mekong',
      sealedTitle: 'Trường mã hóa bằng khóa riêng từng người',
      sealedFields: ['Số CCCD / hộ chiếu', 'Mã số thuế cá nhân', 'Số sổ BHXH', 'Số tài khoản ngân hàng'],
      contractsTitle: 'Kiểm tra hợp đồng & thử việc tự động',
      alerts: [
        { person: 'Trần Thị Mai · Phòng Bán hàng', detail: 'HĐ 12 tháng (lần 1/2), hết hạn 30/11/2026', badge: 'Sắp đến hạn', tone: 'warn' as Tone },
        { person: 'Lê Hoàng Nam · Phòng Quản lý', detail: 'Thử việc tối đa 60 ngày, hưởng 85% lương', badge: 'Đúng chuẩn luật', tone: 'ok' as Tone },
      ],
      exportsTitle: 'Xuất ngay từ hồ sơ nhân sự',
      exports: ['Sổ quản lý lao động (.xlsx, .json)', 'Báo cáo 01/PLI định kỳ (.xlsx, .json)'],
    },
    timekeeping: {
      title: 'Nhập bảng chấm công & sổ phép năm',
      sub: 'Dán từ bảng tính hoặc tải tệp CSV, TSV',
      importBadge: '12/12 dòng hợp lệ',
      otTitle: 'Kiểm tra trần tăng ca 40 giờ/tháng',
      otRows: [
        { name: 'Nguyễn Minh Đức', regular: '26 công', ot: '18 giờ tăng ca', status: 'Đạt (dưới 40h)', tone: 'ok' as Tone },
        { name: 'Phạm Thu Hà', regular: '25 công · 1 nghỉ không lương', ot: '42 giờ tăng ca', status: 'Vượt trần 40h', tone: 'warn' as Tone },
      ],
      leaveTitle: 'Sổ phép năm cộng dồn & thâm niên',
      leavePerson: 'Nguyễn Minh Đức · 6 năm làm việc (+1 ngày thâm niên)',
      leaveStats: [
        ['Phép năm được hưởng', '13 ngày'],
        ['Đã nghỉ trong năm', '4 ngày'],
        ['Số dư còn lại', '9 ngày'],
      ],
    },
    payroll: {
      title: 'Tính lương nháp & phân quyền kín lương',
      sub: 'Quy tắc đang chờ kế toán xác nhận',
      calcItems: [
        { label: 'Bảo hiểm bắt buộc (5 quỹ)', value: 'BHXH, BHYT, BHTN phần nhân viên & doanh nghiệp' },
        { label: 'Thuế thu nhập cá nhân', value: 'Biểu lũy tiến từng phần hoặc khấu trừ 10%' },
        { label: 'Lương tháng 13 & thôi việc', value: 'Tính theo tháng làm việc tròn & Điều 46 BLLĐ' },
      ],
      splitTitle: 'Tách biệt hiển thị giữa Chủ doanh nghiệp và Kế toán',
      ownerBoxTitle: 'Chủ sở hữu & Quản trị viên (Ludy HRM)',
      ownerBoxBody: 'Xem lương nháp từng người. Chốt lương, phiếu lương, file ngân hàng, VietQR và D02-LT, 05/KK-TNCN, 05/QTT-TNCN sắp ra mắt.',
      accountantBoxTitle: 'Kế toán duyệt chéo (Ludy Finance)',
      accountantBoxBody: 'Khi mở hạch toán, chỉ thấy tổng chi phí theo bộ phận và cảnh báo chi tiền mặt.',
    },
    recruiting: {
      title: 'Phễu tuyển dụng gọn & nhận việc một chạm',
      sub: 'Không bắt buộc tạo vị trí tuyển trước',
      openingTitle: 'Nhân viên kinh doanh kênh đại lý · Vùng I',
      stages: [
        { stage: 'Sơ loại', count: '3' },
        { stage: 'Phỏng vấn', count: '2' },
        { stage: 'Đề nghị', count: '1' },
      ],
      calendarTitle: 'Sự kiện ghi trên lịch làm việc',
      calendarEvent: 'Phỏng vấn: Nhân viên kinh doanh · 14:00 22/10/2026',
      calendarPrivacy: 'Tiêu đề lịch không chứa họ tên hay số điện thoại ứng viên',
      hireAction: 'Nhận việc 1 chạm: tạo hồ sơ nhân viên và hợp đồng',
      eraseAction: 'Kết thúc tuyển dụng: xóa sạch thông tin cá nhân ứng viên',
    },
    coworker: {
      title: `${N.finance} chỉ đọc mã ẩn danh & dự phòng khi tắt AI`,
      sub: 'Qua ngân sách tháng trong Ludy AI',
      shieldTitle: 'Lớp chắn dữ liệu trước khi gọi AI',
      keptInServer: 'Giữ lại trên máy chủ: họ tên, CCCD, mã số thuế, BHXH, số tài khoản, địa chỉ',
      sentToModel: 'Chỉ gửi cho AI: mã tạm E1, E2, C1 kèm số liệu đã ẩn danh và cờ kiểm tra',
      briefTitle: `${N.finance} tóm tắt sơ loại ứng viên C1`,
      briefBody: 'Đạt 4/4 kỹ năng bắt buộc, lương mong muốn trong khung. Gợi ý hỏi thêm kinh nghiệm mở đại lý tỉnh.',
      aiOffTitle: 'Khi tắt AI hoặc hết ngân sách tháng',
      aiOffBody: `${N.finance} tạm nghỉ: toàn bộ tính lương nháp, chấm công, phép năm, xuất sổ 01/PLI vẫn chạy đủ.`,
    },
  },
} satisfies AppPageCopy & { fragments: object };

export type HrmCopy = typeof hrmVi;
