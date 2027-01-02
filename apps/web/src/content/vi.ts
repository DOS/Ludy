import { pricingVi } from './pricing';
import { N, team } from './roster';
import { GITHUB_URL } from './site';
import { STATS } from './stats';
// Vietnamese copy of the landing page (the default language). en.ts mirrors this shape; the Dictionary type keeps
// them in step. Company names, amounts and document numbers are example data and stay the same in both languages.
export type Tone = 'ok' | 'warn' | 'accent' | 'neutral';

export const vi = {
  lang: 'vi',
  meta: {
    title: 'Ludy: hệ điều hành doanh nghiệp trọn gói với đội đồng nghiệp AI cho từng phòng ban',
    description:
      `${N.gm} điều phối cả đội: ${N.finance} lo kế toán, ${N.sales} lo hộp thư, khách hàng và bán hàng, ${N.marketing} lo marketing. Bạn chỉ duyệt. Dùng thử bản Cloud miễn phí hoặc tự host mã nguồn mở AGPL-3.0.`,
  },
  nav: {
    label: 'Điều hướng chính',
    skip: 'Bỏ qua tới nội dung',
    product: 'Sản phẩm',
    openSource: 'Mã nguồn mở',
    pricing: 'Bảng giá',
    docs: 'Tài liệu',
    signIn: 'Đăng nhập',
    cta: 'Dùng thử miễn phí',
    toLight: 'Chuyển sang giao diện sáng',
    toDark: 'Chuyển sang giao diện tối',
    otherLang: 'EN',
    otherLangLabel: 'Xem bằng tiếng Anh',
    openMenu: 'Mở menu',
    closeMenu: 'Đóng menu',
    viewAllProducts: 'Xem tất cả sản phẩm',
    mega: {
      title: 'Hệ điều hành doanh nghiệp Ludy',
      subtitle: '9 ứng dụng cốt lõi trên cùng một dữ liệu gốc: kế toán, cộng tác, CRM, marketing, nhân sự, ký số, tin nhắn, phân tích và Ludy AI.',
      btnFree: 'Dùng thử miễn phí',
      btnAll: 'Xem tất cả sản phẩm',
      cta: 'Tìm hiểu thêm',
      footer: [
        { icon: 'ai' as const, title: 'Đội ngũ đồng nghiệp AI', desc: `${N.gm} điều phối xuyên suốt, ${N.finance}/${N.sales}/${N.marketing} xử lý nghiệp vụ nền.`, link: 'Xem đội ngũ AI', target: '#agents' },
        { icon: 'docker' as const, title: 'Mã nguồn mở tự cài (AGPL)', desc: 'Chạy riêng trên máy chủ của bạn với 1 lệnh Docker.', link: 'Xem trên GitHub', target: GITHUB_URL },
        { icon: 'price' as const, title: 'Bảng giá cho OPC & SME', desc: 'Bắt đầu miễn phí, chỉ mở rộng khi đội ngũ cần.', link: 'Xem bảng giá', target: '#bang-gia' }
      ]
    },
    
  },
  hero: {
    eyebrow: 'Dành cho doanh nghiệp nhỏ và vừa tại Việt Nam',
    title: 'Hệ\u00a0điều\u00a0hành doanh\u00a0nghiệp trọn\u00a0gói',
    titlePrefix: 'Hệ\u00a0điều\u00a0hành doanh\u00a0nghiệp',
    titleWords: ['agentic', 'AI', 'trọn\u00a0gói'],
    tagline: 'Đội đồng nghiệp AI cho từng phòng ban, trên một nền tảng duy nhất.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Khám phá các ứng dụng',
  },
  video: {
    heading: 'Xem Ludy vận hành thực tế',
    lead: 'Từ chứng từ, hộp thư đến hợp đồng ký số: đội đồng nghiệp AI chuẩn bị sẵn, bạn chỉ duyệt.',
    fullNote: 'Video giới thiệu 56 giây có thuyết minh và phụ đề tiếng Việt, tiếng Anh.',
    fullAriaLabel: 'Video giới thiệu 56 giây về Ludy có âm thanh và phụ đề',
    trackViLabel: 'Tiếng Việt',
    trackEnLabel: 'English',
  },
  tour: {
    title: 'Ba bước từ hộp thư đến sổ cái, thao tác gọn bằng phím tắt',
    lead: 'Tự kiểm số trước, AI soạn sẵn bút toán, chỉ ghi sổ khi bạn duyệt 2 lớp.',
    sample: 'Dữ liệu mẫu',
    replay: 'Làm lại',
    tablistLabel: 'Các bước quy trình duyệt hóa đơn',
    shortcutsLabel: 'Phím tắt tương tác',
    steps: [
      {
        key: 'receive' as const,
        label: 'Nhận',
        title: 'Gom hóa đơn XML và PDF về một hàng đợi',
        body: 'Chuyển tiếp email hoặc tải tệp lên, hệ thống tách dòng tự động.',
        chip: 'XML / PDF',
        tone: 'neutral',
      },
      {
        key: 'draft' as const,
        label: 'Kiểm & soạn',
        title: `Kiểm tra 5/5 bước, ${N.finance} soạn sẵn định khoản`,
        body: 'Quy tắc cố định kiểm số liệu; AI chỉ đề xuất tài khoản theo nhà cung cấp.',
        chip: '5/5 đạt',
        tone: 'accent',
      },
      {
        key: 'approve' as const,
        label: 'Duyệt & ghi sổ',
        title: 'Bấm phím A xác nhận 2 lớp để ghi vào sổ cái',
        body: 'Sổ sách chỉ thay đổi sau khi người có thẩm quyền xác nhận mã OTP.',
        chip: 'Khóa duyệt 2FA',
        tone: 'ok',
      },
    ],
    preview: {
      windowTitle: 'Ludy Finance · Chứng từ chờ duyệt',
      receiveBadge: 'Đã nhận · 15:58',
      fileName: 'HD-00001284-BaoBiPhuThinh.xml',
      fileMeta: 'PDF + XML · MST 0312 345 678',
      vendor: 'Bao Bì Phú Thịnh',
      invoiceNo: 'HĐ 00001284',
      totalAmount: '32.832.000 ₫',
      queueLabel: 'Hàng đợi hôm nay',
      queueCount: '4 chờ duyệt',
      checksTitle: `${N.finance} · Kiểm tra tự động`,
      checksBadge: '5/5 đạt',
      checks: ['Tổng dòng', 'Thuế 8%', 'MST hợp lệ', 'Mã CQT', 'Không trùng'],
      entryTitle: 'Định khoản đề xuất',
      balanced: 'Cân Nợ / Có',
      accountAlt: { code: '6422', name: 'Chi phí quản lý doanh nghiệp' },
      switchAccount: 'Đổi TK (E)',
      approveHeading: 'Xác nhận 2 lớp để ghi sổ',
      otpLabel: 'Mã xác thực 6 số',
      approveCta: 'Duyệt & ghi sổ (A)',
      approvedTitle: 'Đã ghi vào sổ cái',
      approvedMeta: 'Chị Lan duyệt 2FA lúc 16:05 · TK 152, 1331 / 331',
      paletteLabel: 'Bảng lệnh nhanh',
      paletteHint: 'Chọn nhanh để xem hóa đơn, đổi tài khoản hoặc duyệt 2FA',
      paletteClose: 'Đóng bảng lệnh',
      paletteCommands: [
        { id: 'receive' as const, label: 'Xem hóa đơn mới nhận #00001284', shortcut: '1' },
        { id: 'draft' as const, label: 'Đổi tài khoản định khoản (TK 152 / 6422)', shortcut: 'E' },
        { id: 'approve' as const, label: 'Duyệt 2FA và ghi sổ HĐ 00001284', shortcut: 'A' },
      ],
    },
  },
  shell: {
    label: 'Giao diện Ludy mẫu: Tài chính (Chứng từ chờ duyệt), chi tiết hoá đơn và bảng lệnh',
    org: 'Gạo Sạch Mekong',
    search: 'Tìm kiếm',
    inbox: 'Chứng từ',
    groups: [
      { label: 'Bán hàng', items: ['Hóa đơn bán ra', 'Khách hàng', 'Hàng hóa'] },
      { label: 'Mua hàng', items: ['Nhà cung cấp'] },
      { label: 'Sổ sách & Thuế', items: ['Bút toán', 'Sổ sách', 'Tài sản', 'Thuế'] },
    ],
    user: { name: 'Chị Lan', role: 'Kế toán trưởng' },
    metaWait: '4 cần xem',
    metaDone: '3 cần xem, 1 đã duyệt',
    tabs: ['Chờ duyệt', 'Cảnh báo', 'Đã duyệt'],
    rows: [
      { party: 'Công ty CP Bao Bì Phú Thịnh', sub: 'HĐ 00001284, 14/10/2026', amount: '32.832.000 ₫', account: 'TK 152', flag: '' },
      { party: 'EVN', sub: 'Hoá đơn điện tháng 9', amount: '1.946.780 ₫', account: 'TK 6422', flag: '' },
      { party: 'Viettel', sub: 'Cước viễn thông tháng 9', amount: '880.000 ₫', account: 'TK 6422', flag: '' },
      { party: 'Hợp tác xã Tân Hồng', sub: 'Phiếu mua gạo nguyên liệu', amount: '148.500.000 ₫', account: 'TK 152', flag: 'Thiếu mã CQT' },
    ],
    waiting: 'Chờ duyệt',
    approved: 'Đã duyệt',
    move: 'di chuyển',
    approve: 'duyệt',
    edit: 'sửa',
    detail: {
      title: 'Hoá đơn GTGT 00001284',
      sub: 'Ký hiệu 1C26TPT, ngày 14/10/2026',
      posted: 'Đã ghi sổ',
      meta: [
        ['Người bán', 'Công ty CP Bao Bì Phú Thịnh'],
        ['MST', '0312 345 678'],
        ['Mã CQT', 'M1-26-7F3A2-00001284'],
      ],
      lines: [
        { name: 'Thùng carton 5 lớp 60x40x40', qty: '2.000 cái x 12.500', amount: '25.000.000' },
        { name: 'Băng keo 48mm', qty: '300 cuộn x 18.000', amount: '5.400.000' },
      ],
      totals: [
        ['Cộng tiền hàng', '30.400.000'],
        ['Thuế GTGT 8%', '2.432.000'],
      ],
      grand: ['Tổng thanh toán', '32.832.000 ₫'],
      checksTitle: 'Kiểm tra',
      checksBadge: '5/5 đạt',
      checks: ['Tổng dòng khớp', 'Thuế suất 8% đúng', 'MST hợp lệ', 'Có mã CQT', 'Không trùng hoá đơn đã nhập'],
      entryTitle: 'Bút toán đề xuất, TT133',
      balanced: 'Cân',
      learn: 'Theo quy tắc đã học: cùng mặt hàng của nhà cung cấp này',
      approve: 'Duyệt',
      edit: 'Sửa tài khoản',
      postedNote: 'Đã ghi sổ. Chị Lan xác nhận lúc 16:05 14/10/2026.',
    },
    palette: {
      placeholder: 'Gõ lệnh hoặc tìm kiếm',
      query: 'duyệt',
      group: 'Lệnh',
      commands: [
        { label: 'Duyệt bút toán HĐ 00001284', meta: 'A' },
        { label: 'Mở sổ cái 331', meta: 'Điều hướng' },
        { label: 'Xuất Excel tháng 10', meta: 'Xuất file' },
      ],
      pick: 'chọn',
      run: 'chạy',
      close: 'đóng',
      otpTitle: 'Xác nhận duyệt bút toán',
      otpBody: 'Nhập mã 6 số từ ứng dụng xác thực.',
      otpOk: 'Đã xác nhận',
    },
  },
  entry: {
    debit: 'Nợ',
    credit: 'Có',
    lines: [
      { side: 'debit', account: '152', name: 'Nguyên liệu, vật liệu', amount: '30.400.000' },
      { side: 'debit', account: '1331', name: 'Thuế GTGT được khấu trừ', amount: '2.432.000' },
      { side: 'credit', account: '331', name: 'Phải trả người bán', amount: '32.832.000' },
    ],
  },
  keys: {
    items: [
      { action: 'step' as const, keys: ['J', 'K'], label: 'Chuyển bước' },
      { action: 'edit' as const, keys: ['E'], label: 'Đổi tài khoản' },
      { action: 'approve' as const, keys: ['A'], label: 'Duyệt 2FA' },
      { action: 'palette' as const, keys: ['⌘', 'K'], label: 'Bảng lệnh' },
    ],
  },
  flow: {
    title: 'Bốn bước từ hộp thư đến sổ cái',
    lead: 'Ludy lo ba bước đầu và lưu vết đầy đủ. Bước chốt sổ luôn do người có thẩm quyền trực tiếp duyệt.',
    actorLabel: 'Xử lý',
    timeLabel: 'Lúc',
    invoice: {
      kind: 'Hoá đơn GTGT',
      series: '1C26TPT',
      meta: 'Số 00001284, ngày 14/10/2026',
      sellerLabel: 'Bên bán',
      seller: 'CP Bao Bì Phú Thịnh',
      taxIdLabel: 'MST',
      taxId: '0312 345 678',
      lines: [
        { name: 'Thùng carton 5 lớp, 2.000 cái', amount: '25.000.000' },
        { name: 'Băng keo 48mm, 300 cuộn', amount: '5.400.000' },
        { name: 'Thuế GTGT 8%', amount: '2.432.000' },
      ],
      totalLabel: 'Tổng thanh toán',
      total: '32.832.000 ₫',
    },
    checks: {
      items: ['Tổng từng dòng khớp', 'Thuế suất 8% đúng', 'Mã số thuế hợp lệ', 'Có mã của cơ quan thuế', 'Không trùng hoá đơn đã nhập'],
      foot: 'Thiếu một mục thì hoá đơn bị giữ lại và chuyển cho người.',
    },
    proposal: {
      balanced: 'Cân',
      balancedNote: 'Nợ bằng Có',
      foot: 'Theo quy tắc đã học: cùng mặt hàng của nhà cung cấp này.',
    },
    approve: {
      title: 'Duyệt HĐ 00001284',
      sub: 'Xác nhận 2 lớp để ghi sổ',
      code: '481027',
      button: 'Duyệt và ghi sổ',
    },
    steps: [
      {
        name: 'Nhận',
        body: 'Chuyển tiếp email hoặc tải lên. Ludy nhận hóa đơn XML theo Nghị định 254/2026 và Thông tư 91/2026, cả PDF và ảnh chụp.',
        actor: 'Ludy',
        time: '14/10/2026 15:58',
        confirm: 'Đã nhận',
        final: false,
      },
      {
        name: 'Kiểm tra',
        body: 'Tự đối chiếu tổng tiền từng dòng, thuế suất, mã số thuế, mã cơ quan thuế và hóa đơn trùng. Phần kiểm số chạy hoàn toàn tự động, không phụ thuộc AI.',
        actor: 'Ludy',
        time: '14/10/2026 15:58',
        confirm: '5/5 kiểm tra đạt',
        final: false,
      },
      {
        name: 'Đề xuất',
        body: 'Bút toán theo TT133 vào mục Chờ duyệt kèm lý do chọn tài khoản. Ludy nhớ sẵn tài khoản đã dùng cho từng nhà cung cấp.',
        actor: `${N.finance}`,
        time: '14/10/2026 15:59',
        confirm: 'Đề xuất, chưa ghi sổ',
        final: false,
      },
      {
        name: 'Duyệt',
        body: 'Người phụ trách xem lại, đổi tài khoản nếu cần rồi xác nhận duyệt. Lúc đó bút toán mới chính thức vào sổ.',
        actor: 'Chị Lan, Kế toán trưởng',
        time: '14/10/2026 16:05',
        confirm: 'Đã duyệt và ghi sổ',
        final: true,
      },
    ],
  },
  appCards: {
    title: '9 ứng dụng cốt lõi. Một nguồn dữ liệu duy nhất.',
    desc: `Vận hành trọn bộ 9 ứng dụng cốt lõi qua ${STATS.modules} phân hệ trên một gốc dữ liệu duy nhất, không phải nhập lại chứng từ, khách hàng hay bảng lương.`,
    details: 'Tìm hiểu thêm',
    tryCta: 'Dùng thử miễn phí',
    coworkerPrefix: 'Đồng nghiệp AI:',
    apps: [
      {
        key: 'finance' as const, name: 'Ludy Finance', shortLabel: 'Finance', coworker: N.finance,
        short: 'Hóa đơn, chứng từ, đối soát ngân hàng và sổ kép TT133.',
        bullets: [
          'Đọc hóa đơn đầu vào, tự kiểm tra 5 bước và lên sẵn bút toán chờ duyệt.',
          'Theo dõi công nợ 131/331, đối soát sao kê và chỉ ghi sổ khi bạn duyệt.'
        ]
      },
      {
        key: 'teamwork' as const, name: 'Ludy Teamwork', shortLabel: 'Teamwork', coworker: N.gm,
        short: 'Dự án, cổng khách hàng, wiki SOP, biên lãi và cuộc họp.',
        bullets: [
          'Quản lý dự án, việc cá nhân, cổng khách hàng, wiki SOP, phiếu phát sinh và biên lãi.',
          `Ghi chú gắn hồ sơ, họp in biên bản A4, bấm giờ trên điện thoại và điểm tin nhanh từ ${N.gm}.`
        ]
      },
      {
        key: 'crm' as const, name: 'Ludy CRM', shortLabel: 'CRM', coworker: N.sales,
        short: 'Hộp thư đa kênh, lịch hẹn và phễu chốt đơn.',
        bullets: [
          'Gom tin nhắn khách hàng, bình luận và lịch hẹn về một hộp thư chung.',
          'Theo dõi cơ hội bán hàng và chuyển đơn đã chốt thẳng sang kế toán.'
        ]
      },
      {
        key: 'marketing' as const, name: 'Ludy Marketing', shortLabel: 'Marketing', coworker: N.marketing,
        short: 'Đăng bài đa kênh, chiến dịch Email và đo hiệu quả Ads.',
        bullets: [
          'Lên lịch đăng bài Facebook, Instagram, TikTok, Zalo OA và gửi Email khách hàng.',
          'Theo dõi chi phí, ROAS quảng cáo Meta, Google, TikTok ngay trên một màn hình.'
        ]
      },
      {
        key: 'hr' as const, name: 'Ludy HRM', shortLabel: 'HRM', coworker: N.finance,
        short: 'Hồ sơ nhân viên, chấm công, phép năm và tính lương nháp.',
        bullets: [
          'Quản lý hồ sơ nhân sự, hợp đồng, chấm công và duyệt nghỉ phép nhanh gọn.',
          'Tính nháp bảng lương, BHXH, thuế TNCN và tách quyền xem lương (chốt kỳ, chuyển sổ sắp ra mắt).'
        ]
      },
      {
        key: 'sign' as const, name: 'Ludy eSign', shortLabel: 'eSign', coworker: N.gm,
        short: 'Ký hợp đồng điện tử qua Zalo, QR và thu cọc VietQR.',
        bullets: [
          'Gửi ký hợp đồng qua Zalo hoặc mã QR, khách ký ngay không cần tạo tài khoản.',
          'Lưu vết kiểm toán chống sửa đổi và kiểm tra bản gốc công khai.'
        ]
      },
      {
        key: 'messenger' as const, name: 'Ludy Messenger', shortLabel: 'Messenger', coworker: N.gm,
        short: 'Kênh nhóm nội bộ, tin nhắn trực tiếp và luồng gắn chứng từ.',
        bullets: [
          'Trao đổi theo kênh công khai, kênh riêng tư và tin nhắn trực tiếp trong toàn công ty.',
          `Mở luồng thảo luận gắn trực tiếp vào hóa đơn, hợp đồng, dự án và gọi @${N.gm} ngay trong kênh.`
        ]
      },
      {
        key: 'analytics' as const, name: 'Ludy Analytics', shortLabel: 'Analytics', coworker: N.gm,
        short: 'Tổng quan KPI Tài chính, Bán hàng, Marketing và nguồn dữ liệu ngoài.',
        bullets: [
          'Tự động tổng hợp doanh thu, dòng tiền, chi tiêu quảng cáo, ROAS và phễu CRM theo kỳ 7, 30 hoặc 90 ngày.',
          'Kết nối nguồn dữ liệu ngoài hoặc nhập chuỗi chỉ số hàng ngày từ CSV để theo dõi xu hướng trên một màn hình.'
        ]
      },
      {
        key: 'ai' as const, name: 'Ludy AI', shortLabel: 'Ludy AI', coworker: N.gm,
        short: 'Điều phối đội đồng nghiệp AI, hạn mức ngân sách và hàng chờ duyệt.',
        bullets: [
          `Hỏi đáp và giao việc qua ${N.gm} để điều phối ${N.finance}, ${N.sales}, ${N.marketing} xử lý nghiệp vụ nền theo từng phòng ban.`,
          'Đặt ngân sách tháng, giới hạn rủi ro, nút dừng khẩn cấp và yêu cầu người duyệt trước mọi thao tác quan trọng.'
        ]
      }
    ],
    previews: {
      finance: {
        header: 'Chứng từ chờ duyệt',
        badge: '4 chứng từ',
        rows: [
          { doc: '#00001284', party: 'Bao Bì Phú Thịnh', amount: '32.832.000 ₫', status: '5/5 đạt', tone: 'ok', account: 'TK 152' },
          { doc: '#00001285', party: 'HTX Tân Hồng', amount: '148.500.000 ₫', status: 'Thiếu mã CQT', tone: 'warn', account: 'TK 152' },
        ],
        footerNote: 'Tự nhớ tài khoản theo nhà cung cấp',
        approveLabel: 'Duyệt ghi sổ',
      },
      teamwork: {
        header: 'Ghi chú và việc hôm nay',
        noteTitle: 'Chốt giá gạo ST25 với HTX Tân Hồng trước 25/10',
        noteTag: 'Gắn với nhà cung cấp',
        taskTitle: 'Kiểm tra hóa đơn điện EVN tháng 9',
        taskDue: '16:00',
        stepDone: '1/3 bước',
      },
      crm: {
        channel: 'Zalo OA · Hộp thư chung',
        stage: 'Đặt lịch hẹn',
        customerName: 'Cửa hàng Hoa Mai',
        message: 'Chiều thứ Ba qua kho xem mẫu được không?',
        draftLabel: `${N.sales} gợi ý trả lời`,
        draftReply: 'Mời anh/chị chọn khung 14:00 hoặc 15:30 thứ Ba tại trang đặt lịch.',
      },
      marketing: {
        header: 'Lịch đăng & Quảng cáo',
        badge: '4 kênh',
        postTitle: 'Vụ gặt ST25 mới: ưu đãi đại lý T11',
        postMeta: 'Facebook, Instagram, TikTok, Zalo OA',
        status: 'Chờ duyệt',
        adsLabel: 'Chi tiêu Ads T10',
        adsValue: '13,2 tr ₫ · +22% ROAS',
      },
      sign: {
        header: 'Hợp đồng cung cấp Gạo ST25',
        packetTag: 'PDF 1/2',
        signers: [
          { role: 'Bên bán · Gạo Sạch Mekong', state: 'Đã ký số', tone: 'ok' },
          { role: 'Bên mua · Đợi OTP email', state: 'Chờ ký', tone: 'warn' },
        ],
        depositLabel: 'Đặt cọc VietQR sau ký',
        depositValue: 'Khớp sao kê',
      },
      hr: {
        header: 'Bảng công & lương nháp',
        period: 'T10/2026',
        items: [
          { label: 'Chấm công & tăng ca', value: 'Đạt trần giờ', tone: 'ok' },
          { label: 'Chốt kỳ lương', value: 'Sắp ra mắt', tone: 'warn' },
        ],
      },
      ai: {
        header: 'Ngân sách AI tháng 10',
        killSwitchState: 'Nút dừng sẵn sàng',
        spentLabel: 'Đã dùng tháng này',
        spentValue: '1.550.000 / 3.000.000 ₫',
        pct: 52,
        killSwitchLabel: 'Giới hạn rủi ro mặc định',
      },
    },
  },
  agents: {
    chartTitle: 'Sơ đồ tổ chức',
    chartSub: 'Gạo Sạch Mekong, dữ liệu mẫu',
    legendPerson: 'Người',
    legendAgent: 'Đồng nghiệp AI',
    hint: 'Chọn một vị trí để xem việc đang chờ.',
    budget: 'Ngân sách tháng 10',
    risk: 'Giới hạn rủi ro',
    reportsTo: 'Báo cáo cho',
    waitingFor: 'Đang chờ',
    nodes: [
      { id: 'tuan', kind: 'person', name: 'Anh Tuấn', role: 'Giám đốc', initials: 'AT', avatar: '/avatars/tuan.webp', chip: null, budget: null },
      { id: 'lan', kind: 'person', name: 'Chị Lan', role: 'Kế toán trưởng', initials: 'L', avatar: '/avatars/lan.webp', chip: { tone: 'ok', label: 'Đã duyệt HĐ 1284' }, budget: null },
      { id: 'minh', kind: 'person', name: 'Anh Minh', role: 'Marketing', initials: 'M', avatar: '/avatars/minh.webp', chip: { tone: 'warn', label: '1 bài chờ duyệt' }, budget: null },
      { id: 'acc', kind: 'agent', name: `${N.finance}`, role: 'Báo cáo cho Chị Lan', initials: '', avatar: null, chip: null, budget: { used: '1.240.000', total: '2.000.000 ₫', pct: 62, risk: 'R1' } },
      { id: 'tasks', kind: 'tasks', name: 'Việc nhóm', role: '3 việc đang mở, 1 do agent nhận', initials: '', avatar: null, chip: null, budget: null },
      { id: 'social', kind: 'agent', name: `${N.marketing}`, role: 'Báo cáo cho Anh Minh', initials: '', avatar: null, chip: null, budget: { used: '310.000', total: '1.000.000 ₫', pct: 31, risk: 'R1' } },
    ],
    panels: {
      tuan: {
        kicker: 'Người',
        title: 'Anh Tuấn',
        sub: 'Giám đốc. Đặt ngân sách và giới hạn rủi ro cho từng agent.',
        items: [
          { title: 'Ngân sách agent tháng 10', amount: '3.000.000 ₫', sub: 'Đã dùng 1.550.000 ₫', tone: 'neutral', chip: 'Trong hạn mức', note: '' },
          { title: 'Nút dừng', amount: '', sub: 'Dừng ngay mọi agent của công ty', tone: 'ok', chip: 'Đang bật', note: '' },
        ],
      },
      lan: {
        kicker: 'Người',
        title: 'Chị Lan',
        sub: `Kế toán trưởng. Duyệt bút toán của ${N.finance}.`,
        items: [
          { title: 'HĐ 00001284', amount: '32.832.000 ₫', sub: 'Công ty CP Bao Bì Phú Thịnh', tone: 'ok', chip: 'Đã duyệt ghi sổ', note: '16:05 14/10/2026' },
          { title: 'Phiếu mua gạo', amount: '148.500.000 ₫', sub: 'Hợp tác xã Tân Hồng', tone: 'warn', chip: 'Thiếu mã CQT', note: `${N.finance} chuyển lên, chờ chị xem` },
        ],
      },
      minh: {
        kicker: 'Người',
        title: 'Anh Minh',
        sub: `Marketing. Duyệt bài của ${N.marketing} trước khi đăng.`,
        items: [
          { title: 'Gạo ST25 vụ mới đã về', amount: '', sub: 'Facebook, TikTok, 19:30 18/10/2026', tone: 'warn', chip: 'Chờ anh duyệt', note: '' },
        ],
      },
      acc: {
        kicker: 'Đồng nghiệp AI',
        title: `${N.finance}`,
        sub: 'Báo cáo cho Chị Lan (Kế toán trưởng). Được đề xuất, không được ghi sổ.',
        items: [
          { title: 'HĐ 00001284', amount: '32.832.000 ₫', sub: 'Công ty CP Bao Bì Phú Thịnh', tone: 'ok', chip: '5/5 kiểm tra đạt', note: 'Nợ 152, 1331 / Có 331' },
          { title: 'Phiếu mua gạo', amount: '148.500.000 ₫', sub: 'Hợp tác xã Tân Hồng', tone: 'warn', chip: 'Thiếu mã CQT', note: 'Đã chuyển lên Chị Lan' },
          { title: 'Điện EVN tháng 9', amount: '1.946.780 ₫', sub: 'TK 6422', tone: 'ok', chip: 'Sẵn sàng duyệt', note: '' },
        ],
      },
      tasks: {
        kicker: 'Việc nhóm',
        title: 'Việc nhóm',
        sub: 'Việc cho người và cho agent, có hạn và người chịu trách nhiệm.',
        items: [
          { title: 'Đối chiếu công nợ Bao Bì Phú Thịnh', amount: '', sub: `Giao cho ${N.finance}, hạn 20/10/2026`, tone: 'accent', chip: `${N.finance} đang làm`, note: '' },
          { title: 'Bổ sung mã CQT phiếu HTX Tân Hồng', amount: '', sub: 'Giao cho Chị Lan, hạn 21/10/2026', tone: 'neutral', chip: 'Đang mở', note: '' },
          { title: 'Chụp ảnh gạo ST25 cho bài đăng', amount: '', sub: 'Giao cho Anh Minh, hạn 18/10/2026', tone: 'neutral', chip: 'Đang mở', note: '' },
        ],
      },
      social: {
        kicker: 'Đồng nghiệp AI',
        title: `${N.marketing}`,
        sub: 'Báo cáo cho Anh Minh (Marketing). Soạn và lên lịch bài đăng, mọi bài đều chờ người duyệt.',
        items: [
          { title: 'Gạo ST25 vụ mới đã về', amount: '', sub: 'Facebook, TikTok, 19:30 18/10/2026', tone: 'warn', chip: 'Chờ Anh Minh duyệt', note: '' },
        ],
      },
    },
    edgeLabel: 'AI đề xuất, bạn duyệt',
    team: {
      title: '6 đồng nghiệp AI theo từng phòng ban',
      lead: `${N.gm} là đầu mối hỏi đáp và giao việc duy nhất; các đồng nghiệp chuyên môn xử lý việc nền và chờ bạn duyệt.`,
      members: team('vi'),
      leadNote: `${N.gm} điều phối toàn bộ 9 ứng dụng; ${N.finance}, ${N.marketing}, ${N.sales} đang vận hành trong gói hiện tại (${N.hr} và ${N.sign} sắp tách vai riêng, hiện do ${N.finance} và ${N.gm} phụ trách).`,
    },
    matrix: {
      title: 'Ma trận phân quyền và giới hạn cứng',
      lead: 'Mọi tác vụ gắn rõ mức tự động, mức cần duyệt hay khóa cứng ở tầng lõi.',
      tiers: {
        autonomous: 'AI tự làm',
        approval: 'Người duyệt',
        locked: 'Khóa cứng ở lõi',
      },
      rows: [
        { action: 'Đọc hóa đơn XML/PDF, đối chiếu 5 bước và soạn nháp', owner: `${N.finance}`, tier: 'autonomous' as const },
        { action: 'Gom tin nhắn, rà biến động bảng lương và điều khoản hợp đồng', owner: `${N.sales} · ${N.finance} · ${N.gm}`, tier: 'autonomous' as const },
        { action: 'Gửi phản hồi khách hàng, email và lịch đăng mạng xã hội (1 chạm)', owner: `${N.sales} · ${N.marketing}`, tier: 'approval' as const },
        { action: 'Ghi bút toán vào sổ cái (2FA); chốt kỳ lương mở sau xác nhận quy tắc', owner: `${N.finance}`, tier: 'approval' as const },
        { action: 'Sửa hoặc xóa bút toán, hợp đồng đã niêm phong', owner: 'Kernel', tier: 'locked' as const },
        { action: 'Mời thành viên, đổi phân quyền, tăng ngân sách hay tắt nút dừng', owner: 'Kernel', tier: 'locked' as const },
      ],
    },
  },
  modules: {
    title: 'Mỗi phòng một phân hệ, chung một sơ đồ',
    lead: 'Người và đồng nghiệp AI của từng phòng làm việc trên cùng dữ liệu, cùng quy trình duyệt và cùng nhật ký thay đổi. Bật phân hệ nào thì dùng phân hệ đó.',
    deptLabel: 'Phòng của',
    pageLink: 'Xem trang giới thiệu',
    finance: {
      name: 'Ludy Finance',
      body: 'Chứng từ chờ duyệt cho hoá đơn mua và bán, sổ nhật ký chung, sổ cái, báo cáo tài chính nháp, phiếu thu chi, sao kê ngân hàng nhập từ Excel hoặc CSV, tài sản, tệp tờ khai thuế GTGT, Excel theo mẫu nhập liệu MISA SME, sổ riêng cho từng pháp nhân và khoá sổ theo tháng.',
      points: [
        'Hoá đơn bán ra: số bị hở trong dãy được chỉ ra trước khi nộp tờ khai',
        'Hoá đơn mua vào: gửi thư xin khách bổ sung hoá đơn còn thiếu',
        'Hoá đơn thay thế và điều chỉnh được ghi theo hoá đơn gốc',
        'Lịch thuế theo từng khách hàng, kết chuyển cuối năm, gói lưu trữ năm tài chính',
      ],
      soonLabel: 'Sắp ra mắt',
      soon: 'Lấy danh sách hoá đơn từ cổng thuế và đối chiếu hoá đơn bán ra với cổng thuế',
      people: [
        { name: 'Chị Lan', initials: 'L', agent: false },
        { name: `${N.finance}`, initials: '', agent: true },
      ],
      inboxTitle: 'Chứng từ chờ duyệt',
      inboxSub: '1 đã ghi sổ, 3 đang chờ duyệt',
      inbox: [
        { title: 'HĐ 00001284, Bao Bì Phú Thịnh', amount: '32.832.000 ₫', account: 'TK 152, 1331', tone: 'ok', label: 'Đã ghi sổ' },
        { title: 'Phiếu mua gạo, HTX Tân Hồng', amount: '148.500.000 ₫', account: 'TK 152', tone: 'warn', label: 'Thiếu mã CQT' },
        { title: 'Hoá đơn điện EVN tháng 9', amount: '1.946.780 ₫', account: 'TK 6422', tone: 'ok', label: 'Sẵn sàng duyệt' },
        { title: 'Cước Viettel tháng 9', amount: '880.000 ₫', account: 'TK 6422', tone: 'ok', label: 'Sẵn sàng duyệt' },
      ],
      tail: 'Tài khoản được nhớ theo từng nhà cung cấp. Lần sau Ludy đề xuất đúng tài khoản Chị Lan đã chọn.',
      taccount: {
        title: 'Sổ chi tiết TK 331',
        sub: 'Bao Bì Phú Thịnh, sau khi Chị Lan duyệt',
        debit: 'Nợ',
        credit: 'Có',
        debitRow: ['Thanh toán 03/10', '18.360.000'],
        creditRows: [
          ['Số dư đầu kỳ 01/10', '18.360.000'],
          ['HĐ 00001284, 14/10', '32.832.000'],
        ],
        balanceLabel: 'Số dư Có',
        balance: '32.832.000',
      },
      vat: {
        title: 'Thuế GTGT đầu vào dự kiến quý IV',
        total: '2.688.980',
        rows: [
          { name: 'Bao Bì Phú Thịnh', amount: '2.432.000', pct: 90.4 },
          { name: 'EVN', amount: '176.980', pct: 6.6 },
          { name: 'Viettel', amount: '80.000', pct: 3 },
        ],
      },
      sales: {
        title: 'Hoá đơn bán ra, kiểm tra số hở',
        sub: 'Ký hiệu 1C26TGM, năm 2026',
        first: 401,
        last: 420,
        gaps: [412, 417],
        summary: 'Đã ghi từ số 00000401 đến 00000420, thiếu 2 số: 00000412 và 00000417',
        hint: 'Số hở là hoá đơn bán ra chưa được ghi, hoặc hoá đơn đã huỷ. Kiểm tra trước khi nộp tờ khai.',
      },
    },
    agents: {
      name: 'Ludy AI',
      body: 'Thêm vị trí AI, chọn người quản lý, ngân sách tháng và giới hạn rủi ro trong cài đặt đội ngũ AI.',
      budgetLabel: 'Ngân sách tháng 10',
      running: 'Đang chạy',
      roster: [
        { name: `${N.finance}`, risk: 'R1', manager: 'Quản lý: Chị Lan', spent: '1.240.000 / 2.000.000 ₫', pct: 62 },
        { name: `${N.marketing}`, risk: 'R1', manager: 'Quản lý: Anh Minh', spent: '310.000 / 1.000.000 ₫', pct: 31 },
      ],
    },
    tasks: {
      name: 'Việc nhóm',
      body: 'Một danh sách việc nhóm cho cả người và vị trí AI, có hạn và người nhận.',
      doneLabel: 'Đã xong',
      items: [
        { title: 'Đối chiếu công nợ Bao Bì Phú Thịnh', who: `${N.finance}`, initials: '', agent: true, due: '20/10/2026', done: false },
        { title: 'Bổ sung mã CQT phiếu HTX Tân Hồng', who: 'Chị Lan', initials: 'L', agent: false, due: '21/10/2026', done: false },
        { title: 'Chụp ảnh gạo ST25 cho bài đăng', who: 'Anh Minh', initials: 'M', agent: false, due: '18/10/2026', done: false },
        { title: 'Xuất sổ nhật ký chung tháng 9', who: `${N.finance}`, initials: '', agent: true, due: '15/10/2026', done: true },
      ],
    },
    notes: {
      name: 'Ludy Teamwork',
      body: 'Việc của tôi, Việc nhóm, Ghi chú và Cuộc họp ở cùng một chỗ. Ghi chú về khách hàng, nhà cung cấp, chứng từ, bút toán và lịch hẹn, riêng của bạn hoặc dùng chung với các thành viên; tìm không cần gõ dấu, cả trong Ctrl K.',
      points: [
        'Ghi chú riêng chỉ bạn đọc được, ghi chú dùng chung thì mọi thành viên của tổ chức, trừ người chỉ xem, cùng đọc',
        'Ghi chú viết từ màn hình của nhà cung cấp, khách hàng, chứng từ, bút toán hoặc lịch hẹn thì hiện ngay ở đó',
        'Tải ghi chú và việc của bạn về dưới dạng Markdown hoặc JSON',
      ],
      people: [{ name: 'Chị Lan', initials: 'L', agent: false }],
      listTitle: 'Ghi chú',
      linkLabel: 'Gắn với',
      pinned: 'Đã ghim',
      private: 'Riêng tư',
      shared: 'Dùng chung',
      items: [
        { title: 'Hoá đơn điện về trễ, nhắc bên khách ngày 5', tags: ['hoá đơn', 'nhắc việc'], link: 'Nhà cung cấp: EVN', pinned: true, shared: true },
        { title: 'Chốt giá gạo ST25 với HTX Tân Hồng trước 25/10', tags: ['giá'], link: 'Nhà cung cấp: Hợp tác xã Tân Hồng', pinned: false, shared: false },
        { title: 'Họp tư vấn mua gạo sỉ: khách muốn giao hàng hai đợt', tags: ['lịch hẹn'], link: 'Lịch hẹn: Gạo Sạch Miền Tây, 20/10', pinned: false, shared: true },
      ],
      todoTitle: 'Việc của tôi',
      todoSub: 'Chỉ mình bạn thấy',
      groups: [
        {
          label: 'Quá hạn',
          tone: 'warn',
          items: [{ title: 'Gọi HTX Tân Hồng xin mã CQT', meta: '16/10/2026', remind: false, note: '', steps: '' }],
        },
        {
          label: 'Hôm nay',
          tone: 'accent',
          items: [{ title: 'Kiểm tra hoá đơn EVN tháng 9', meta: '16:00, nhắc lúc 15:30', remind: true, note: '', steps: 'Đã xong 1 trên 3 bước' }],
        },
        {
          label: '7 ngày tới',
          tone: 'neutral',
          items: [{ title: 'Đối chiếu công nợ Bao Bì Phú Thịnh', meta: '20/10/2026', remind: false, note: 'Đã giao thành việc nhóm', steps: '' }],
        },
      ],
    },
    crm: {
      name: 'Ludy CRM',
      body: 'Hộp thư chung, bình luận mạng xã hội, danh bạ liên hệ, công ty, phễu cơ hội và lịch hẹn dùng chung dữ liệu với kế toán.',
      points: [
        'Hộp thư chung cho tin nhắn Zalo OA và bình luận khách hàng trên một màn hình',
        'Danh bạ liên hệ và công ty dùng chung với Ludy Finance, bảng cơ hội và trang đặt lịch hẹn',
      ],
      people: [
        { name: 'Chị Hoa', initials: 'H', agent: false },
        { name: `${N.sales}`, initials: '', agent: true },
      ],
    },
    marketing: {
      name: 'Ludy Marketing',
      body: 'Lên lịch bài đăng đa kênh, theo dõi quảng cáo, gửi Email Marketing đúng luật và xem báo cáo hiệu quả trong một ứng dụng.',
      points: [
        'Lên lịch bài đăng đa kênh (Facebook, Instagram, TikTok, LinkedIn, Zalo OA) qua bước duyệt',
        'Theo dõi quảng cáo Meta, Google, TikTok, Email Marketing và báo cáo tổng hợp từng mảng',
      ],
      people: [
        { name: 'Anh Minh', initials: 'M', agent: false },
        { name: `${N.marketing}`, initials: '', agent: true },
      ],
      weekLabel: 'Lịch đăng tuần 16/10 đến 22/10/2026',
      todayLabel: 'Hôm nay',
      days: [
        { label: 'T6 16/10', today: false, post: { title: 'Quy trình xay xát', time: '09:00', channels: ['Facebook'], state: 'Đã đăng', tone: 'ok', art: 'mill' } },
        { label: 'T7 17/10', today: false, post: null },
        { label: 'CN 18/10', today: true, post: { title: 'Gạo ST25 vụ mới đã về', time: '19:30', channels: ['Facebook', 'TikTok'], state: 'Chờ Anh Minh duyệt', tone: 'warn', art: 'rice' } },
        { label: 'T2 19/10', today: false, post: null },
        { label: 'T3 20/10', today: false, post: { title: 'Tuyển nhân viên kho', time: '08:30', channels: ['LinkedIn'], state: 'Đã duyệt', tone: 'ok', art: 'warehouse' } },
        { label: 'T4 21/10', today: false, post: null },
        { label: 'T5 22/10', today: false, post: null },
      ],
    },
    // The booking pieces the Ludy CRM page and the sales coworker's suggestion draw.
    sales: {
      calendar: {
        title: 'Lịch ngoài của Chị Hoa',
        provider: 'Google Calendar',
        state: 'Đã kết nối',
        rows: [
          ['Đọc giờ bận, không đọc tiêu đề', 'Có'],
          ['Ghi lịch hẹn vào lịch này', 'Bật'],
          ['Đồng bộ lần cuối', '14:05 18/10/2026'],
        ],
      },
      pageTitle: 'Tư vấn mua gạo sỉ',
      pageSub: '30 phút, tại kho Long An',
      slotsLabel: 'Giờ còn trống tuần 19/10',
      days: [
        { label: 'T2 19/10', slots: ['09:00', '10:30', '14:00'] },
        { label: 'T3 20/10', slots: ['08:30', '14:00', '15:30'], picked: '14:00' },
        { label: 'T4 21/10', slots: ['09:30'] },
        { label: 'T5 22/10', slots: [] },
      ],
      noSlots: 'Kín lịch',
      pickedLabel: 'Đã chọn',
      booked: { title: 'Lịch hẹn mới', who: 'Cty TNHH Gạo Sạch Miền Tây', when: '14:00, T3 20/10/2026', state: 'Đã xác nhận' },
      suggest: `Khách nhắn "chiều thứ Ba được không?": ${N.sales} gợi ý 14:00 hoặc 15:30, Chị Hoa xem rồi gửi trả lời.`,
    },
    hr: {
      name: 'Ludy HRM',
      body: 'Hồ sơ nhân viên mã hóa từng người, hợp đồng, chấm công, sổ phép năm, tính lương nháp và tuyển dụng gọn cho SME.',
      points: [
        'Hồ sơ mã hóa riêng từng nhân viên, theo dõi hợp đồng, thử việc và xuất sổ quản lý lao động',
        'Dán bảng chấm công từ Excel, cảnh báo vượt trần 40 giờ tăng ca và cộng dồn phép năm theo thâm niên',
        'Tính nháp lương tháng, bảo hiểm, thuế TNCN và tách biệt quyền xem lương giữa chủ doanh nghiệp và kế toán',
        `Tuyển dụng gọn, nhận việc một chạm và ${N.finance} rà biến động trên dữ liệu ẩn danh`,
      ],
      soonLabel: 'Sắp ra mắt',
      soon: 'Chốt kỳ lương chính thức, file ngân hàng, mã VietQR chi lương, đẩy tổng chi phí sang Finance, bảng kê thuế/BHXH và gửi phiếu lương',
    },
    sign: {
      name: 'Ludy eSign',
      body: 'Soạn hợp đồng hoặc tải PDF và .docx, ghép bộ 1-5 tài liệu, gửi qua Zalo OA hoặc quét mã QR, nhận cọc VietQR và xác minh ngoại tuyến.',
      points: [
        'Chuyển tệp Word (.docx) sang PDF A4 chuẩn dấu, ghép bộ 1-5 tài liệu và soạn nhanh từ 6 mẫu SME',
        'Đặt ô chữ ký, con dấu đỏ, ký nháy tất cả các trang, công thức tính VAT và rà điều khoản AI tùy chọn',
        'Gửi link Zalo OA, quét mã QR ký tại quầy bằng điện thoại, OTP email và gắn thương hiệu riêng',
        'Nối từ báo giá CRM, biên bản họp, thu cọc VietQR sau ký và xuất gói kiểm toán',
      ],
      soonLabel: 'Sắp ra mắt',
      soon: 'Kết nối chữ ký số công cộng Việt Nam (VNPT SmartCA, Viettel MySign, MISA eSign) và xác thực hợp đồng lao động điện tử',
    },
  },
  trust: {
    title: 'Mã nguồn mở minh bạch, dữ liệu thuộc về bạn',
    lead: 'Dùng ngay bản Cloud hoặc tự cài trên máy chủ riêng; toàn bộ dữ liệu luôn xuất được bất kỳ lúc nào.',
    metrics: [
      { key: 'modules', label: 'Phân hệ lõi mã nguồn mở', hint: '9 ứng dụng cốt lõi chung một sổ' },
      { key: 'testCases', label: 'Ca kiểm thử tự động', hint: 'Chạy trước mỗi bản phát hành' },
      { key: 'invariantSuites', label: 'Bộ kiểm thử an toàn', hint: 'Khóa ranh giới dữ liệu & quyền duyệt' },
      { key: 'operations', label: 'Tác vụ lõi kiểm chứng', hint: 'Lệnh ghi và truy vấn chuẩn hóa' },
    ],
    mapTitle: 'Máy chủ & dữ liệu của bạn',
    mapBadge: 'AGPL-3.0',
    mapBoundary: 'Chỉ gửi phần cần xử lý',
    mapParts: ['Ứng dụng Ludy', 'Cơ sở dữ liệu Postgres', 'Tệp & hóa đơn gốc'],
    mapAi: 'Model AI tùy chọn',
    mapAiNote: 'Bật tắt chủ động; tắt AI hệ thống vẫn chạy đủ nghiệp vụ lõi.',
    mapAiChip: 'Tắt AI vẫn chạy đủ',
    cards: [
      { key: 'open', title: 'Mã nguồn mở AGPL-3.0', body: 'Kiểm chứng toàn bộ mã nguồn công khai trên GitHub.' },
      { key: 'vn', title: 'Chuẩn nghiệp vụ Việt Nam', body: 'Hóa đơn XML, sổ TT133, ký Zalo OA và đối soát VietQR.' },
      { key: 'export', title: 'Không khóa dữ liệu', body: 'Xuất Excel, Markdown và tệp gốc bất kỳ lúc nào.' },
    ],
  },
  pricing: pricingVi,
  faq: {
    title: 'Câu hỏi thường gặp',
    items: [
      {
        q: 'Không rành kế toán có tự vận hành được không?',
        a: 'Được. Khi tải ảnh hóa đơn hoặc chuyển tiếp email XML, hệ thống tự kiểm tra số liệu, giải thích tài khoản đề xuất và chỉ ra chỗ còn thiếu để bạn duyệt.',
      },
      {
        q: 'Đồng nghiệp AI có tự ghi sổ không?',
        a: `Không. ${N.finance} và các đồng nghiệp AI chỉ kiểm tra, soạn sẵn bản nháp; chỉ người có quyền bấm duyệt (có xác thực hai lớp) mới ghi vào sổ sách.`,
      },
      {
        q: 'Ludy đọc được những định dạng chứng từ nào?',
        a: 'Hóa đơn điện tử XML được đọc và kiểm tra trực tiếp không cần AI. Tệp PDF và ảnh chụp được đọc bằng model AI do bạn chọn.',
      },
      {
        q: 'Bản Cloud khác gì so với bản Tự host?',
        a: 'Cả hai dùng cùng một mã nguồn. Bản Cloud giúp bạn mở tài khoản dùng thử miễn phí ngay không cần quản trị hạ tầng; bản Tự host cài trực tiếp trên máy chủ của bạn.',
      },
      {
        q: 'Tôi có thể mời kế toán dịch vụ vào làm chung không?',
        a: 'Có. Bạn có thể mời kế toán ngoài với phân quyền riêng, hoặc xuất thẳng sổ nhật ký và sổ cái ra Excel.',
      },
      {
        q: 'Nếu sau này không dùng nữa thì lấy lại dữ liệu thế nào?',
        a: 'Bạn luôn chủ động xuất toàn bộ sổ sách kế toán, tệp hóa đơn gốc, hợp đồng đã niêm phong và ghi chú ra định dạng chuẩn.',
      },
    ],
    closingCta: {
      title: 'Sẵn sàng vận hành gọn trên một hệ thống',
      body: 'Tạo tài khoản Ludy Cloud dùng thử miễn phí trong 1 phút, hoặc tự cài đặt mã nguồn mở trên máy chủ riêng.',
      primary: 'Dùng thử miễn phí',
      secondary: 'Xem cách tự host',
    },
  },
  footer: {
    navLabel: 'Liên kết chân trang',
    tagline: 'Hệ điều hành doanh nghiệp cho doanh nghiệp nhỏ và vừa tại Việt Nam. Mã nguồn mở AGPL-3.0.',
    license: 'Mã nguồn mở theo giấy phép AGPL-3.0',
    github: 'GitHub',
    docs: 'Tài liệu',
    security: 'Bảo mật',
    privacy: 'Quyền riêng tư',
    terms: 'Điều khoản',
    support: 'Hỗ trợ',
    copyright: `© ${new Date().getUTCFullYear()} Ludy`,
  },
};

export type Dictionary = typeof vi;
