// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese copy of the Ludy Cộng tác page (/cong-tac). teamwork-en.ts mirrors this shape.
// Company names, amounts and dates are example data (Gạo Sạch Mekong).
import type { AppPageCopy } from './app-page';
import { N } from './roster';

export const teamworkVi = {
  appName: 'Ludy Cộng tác',
  meta: {
    title: 'Ludy Cộng tác: việc cá nhân, việc nhóm, ghi chú và cuộc họp trong một ứng dụng',
    description:
      'Ludy Cộng tác gom Việc của tôi, Việc nhóm, Ghi chú gắn thẳng vào khách hàng và chứng từ, cùng Cuộc họp lưu bản ghi và tóm tắt biên bản với AI.',
  },
  ogTitle: 'Việc cá nhân, việc nhóm, ghi chú và cuộc họp trong một nơi.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Việc cá nhân, việc nhóm, ghi chú và cuộc họp trong một nơi.',
    lead: `Gom việc hằng ngày, ghi chú gắn thẳng với khách hàng và biên bản cuộc họp vào một chỗ. ${N.gm} hỗ trợ chép lời, tóm tắt nháp khi bật AI.`,
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Dùng ngay trên Ludy Cloud không cần cài đặt, hoặc tự host mã nguồn mở AGPL-3.0.',
  },
  how: {
    title: 'Bốn màn hình cho nhịp làm việc hằng ngày',
    lead: 'Dùng ngay cho đội ngũ nhỏ, chạy đầy đủ kể cả khi tắt AI.',
    steps: [
      { name: 'Việc của tôi', body: 'Tạo đầu việc riêng có hạn, giờ nhắc và các bước nhỏ. Chỉ mình bạn đọc được.', outcome: 'Riêng tư tuyệt đối', tone: 'neutral' },
      { name: 'Việc nhóm', body: 'Giao việc rõ hạn theo bảng tiến độ cho từng vị trí người hoặc đồng nghiệp AI.', outcome: 'Cả nhóm theo dõi', tone: 'accent' },
      { name: 'Ghi chú', body: 'Viết nhanh bằng Markdown, giữ riêng hoặc chia sẻ nhóm, gắn thẳng vào khách hàng hay hóa đơn.', outcome: 'Hiện đúng ngữ cảnh', tone: 'ok' },
      { name: 'Cuộc họp', body: 'Ghi âm khi mọi người đồng ý, xem bản chép lời, tóm tắt nháp, đầu việc và in biên bản A4.', outcome: 'Có biên bản gọn', tone: 'ok' },
    ],
  },
  groups: {
    title: 'Việc Ludy Cộng tác làm hôm nay',
    lead: 'Đủ bốn không gian thiết yếu: Việc của tôi, Việc nhóm, Ghi chú và Cuộc họp trên cùng một dữ liệu.',
    items: [
      {
        id: 'viec-cua-toi-va-viec-nhom',
        title: 'Việc của tôi và bảng Việc nhóm',
        lead: 'Danh sách việc riêng tách bạch hoàn toàn với bảng việc nhóm giao theo vị trí và hạn hoàn thành.',
        points: [
          'Chia sẵn Quá hạn, Hôm nay và 7 ngày tới kèm chuông nhắc đúng giờ; chỉ mình bạn thấy việc riêng',
          'Chuyển việc riêng thành Việc nhóm trong một chạm để giao cho đồng nghiệp hoặc vị trí AI phụ trách',
          'Tải toàn bộ ghi chú và việc riêng về máy dưới dạng Markdown hoặc JSON bất cứ lúc nào',
        ],
      },
      {
        id: 'ghi-chu',
        title: 'Ghi chú riêng tư và dùng chung',
        lead: 'Soạn nhanh bằng Markdown, giữ mặc định riêng tư và chia sẻ cho cả nhóm chỉ khi bạn xác nhận.',
        points: [
          'Mọi ghi chú mới bắt đầu riêng tư; chỉ người viết mới có quyền chuyển sang dùng chung cho tổ chức',
          'Hỗ trợ tiêu đề, danh sách, ô đánh dấu, thẻ phân loại, ghim đầu trang và khôi phục từ thùng rác 30 ngày',
          'Không lo mất ngữ cảnh: ghi chú chia sẻ giúp cả đội nắm thông tin thống nhất mà không trôi tin nhắn',
        ],
      },
      {
        id: 'ngay-cho-lam-viec',
        title: 'Ghi chú gắn ngay cạnh hồ sơ làm việc',
        lead: 'Bảng Ghi chú xuất hiện ngay trên màn hình khách hàng, nhà cung cấp, chứng từ và lịch hẹn.',
        points: [
          'Ghi chú viết tại màn hình hóa đơn, bút toán hay khách hàng sẽ tự gắn và hiện lại đúng hồ sơ đó',
          'Chọn giữ riêng cho mình hoặc chia sẻ cho đội ngay lúc tạo ghi chú tại từng hồ sơ',
          'Tìm ghi chú cực nhanh theo tiêu đề, thẻ hay nội dung, gõ không cần dấu ngay trong bảng lệnh Ctrl K',
        ],
      },
      {
        id: 'cuoc-hop',
        title: 'Cuộc họp: ghi âm có đồng ý, tóm tắt AI và biên bản A4',
        lead: 'Lưu bản ghi an toàn, gắn thẳng vào khách hàng hay cơ hội CRM và xuất biên bản A4 khi chốt họp.',
        points: [
          'Ghi trực tiếp trong Ludy, tải tệp lên hoặc ghi bằng tiện ích trình duyệt sau khi xác nhận đồng ý ghi âm',
          'Âm thanh mã hóa riêng từng cuộc họp với thời hạn tự xóa linh hoạt (ngay sau chép lời, 7, 30 hoặc 90 ngày)',
          `Khi bật AI, ${N.gm} chép lời và soạn nháp tóm tắt, đầu việc riêng cho người ghi duyệt trước khi chia sẻ`,
        ],
      },
    ],
  },
  coworker: {
    title: `${N.gm} làm gì trong Ludy Cộng tác`,
    lead: `${N.gm} hỗ trợ chép lời và tóm tắt nháp cuộc họp khi bạn gọi; các vị trí AI nhận Việc nhóm khi được giao. Tắt AI mọi tính năng cốt lõi vẫn chạy đủ.`,
    doesTitle: `${N.gm} và đội AI làm`,
    does: [
      `Chép lời và soạn nháp tóm tắt, quyết định, đầu việc cuộc họp riêng cho người ghi xem trước`,
      'Nhận đầu việc trong bảng Việc nhóm khi bạn chủ động giao và xác nhận mô tả',
    ],
    doesNotTitle: `${N.gm} và đội AI không làm`,
    doesNot: [
      'Không bao giờ đọc, sửa hay động vào Ghi chú riêng và Việc của tôi của bạn',
      'Không tự ý ghi âm và không tự chia sẻ bản nháp cuộc họp trước khi bạn duyệt',
    ],
  },
  audience: {
    title: 'Ludy Cộng tác dành cho ai',
    lead: 'Gọn nhẹ cho đội ngũ muốn giữ việc, ghi chú và biên bản họp ngay cạnh sổ sách và khách hàng.',
    items: [
      {
        title: 'Chủ doanh nghiệp nhỏ',
        body: 'Nắm tiến độ cả đội, việc riêng và biên bản họp với khách trên một nơi thay vì nhiều ứng dụng rời.',
      },
      {
        title: 'Kế toán và chăm sóc khách hàng',
        body: 'Ghi chú trực tiếp lên hóa đơn, nhà cung cấp hay cơ hội CRM để cả nhóm phối hợp không sót việc.',
      },
      {
        title: 'Đội tự cài đặt',
        body: 'Mã nguồn mở AGPL-3.0, mọi ghi chú và tệp ghi âm mã hóa lưu gọn trên máy chủ của công ty bạn.',
      },
    ],
  },
  faq: {
    title: 'Câu hỏi về Ludy Cộng tác',
    items: [
      {
        q: 'Ludy Notes đã đi đâu?',
        a: 'Ludy Notes đã gom cùng Việc của tôi, Việc nhóm và Cuộc họp thành ứng dụng Ludy Cộng tác. Đường dẫn cũ tự chuyển về trang này.',
      },
      {
        q: 'Ai đọc được Việc của tôi và ghi chú riêng?',
        a: 'Chỉ mình bạn đọc được, kể cả chủ sở hữu hay quản trị viên cũng không xem được. Chỉ bạn mới quyết định chuyển sang dùng chung.',
      },
      {
        q: 'Ai xem được bản ghi và tóm tắt AI của cuộc họp?',
        a: 'Bản nháp chép lời và tóm tắt chỉ hiện cho người ghi. Đồng nghiệp chỉ đọc được sau khi người ghi xem lại và bấm chia sẻ.',
      },
      {
        q: 'Nhắc việc của Việc của tôi hoạt động thế nào?',
        a: 'Nhắc việc hiện ngay trên chuông thông báo trong Ludy lúc 8:00 ngày đến hạn hoặc trước 30 phút so với giờ bạn đặt.',
      },
      {
        q: 'Tắt AI thì Ludy Cộng tác có dùng được không?',
        a: 'Có. Toàn bộ Việc của tôi, Việc nhóm, Ghi chú Markdown, tìm kiếm và lưu biên bản cuộc họp đều chạy bình thường khi tắt AI.',
      },
    ],
  },
  cta: {
    title: 'Trải nghiệm Ludy Cộng tác cho đội ngũ của bạn',
    body: 'Tạo tài khoản Ludy Cloud dùng thử miễn phí trong 1 phút, hoặc tự host mã nguồn mở bằng Docker Compose.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Xem cách tự host',
  },
  fragments: {
    sample: 'Dữ liệu mẫu',
    screenLabel: 'Ứng dụng Ludy Cộng tác với biểu đồ tiến độ, khối lượng việc và bảng ghi chú',
    menuItems: ['Việc của tôi', 'Việc nhóm', 'Ghi chú', 'Cuộc họp'],
    activeMenuItem: 2,
    note: {
      label: 'Một ghi chú đang mở',
      title: 'Hóa đơn điện về trễ, nhắc bên khách ngày 5',
      tabs: ['Viết', 'Xem trước'],
      current: 1,
      heading: 'Điện tháng 9',
      bullets: ['Hóa đơn về ngày 12, trễ 7 ngày', 'Nhắc bên khách trước ngày 5 hằng tháng'],
      checks: [
        { text: 'Hỏi EVN về kỳ chốt số', done: true },
        { text: 'Gửi lại bảng giá cho khách', done: false },
      ],
      linkText: 'Xem bảng giá của EVN',
      tags: ['hóa đơn', 'nhắc việc'],
      saved: 'Đã lưu',
      attachedLabel: 'Gắn với',
      attached: 'Nhà cung cấp: EVN',
    },
    share: {
      title: 'Chuyển ghi chú thành dùng chung',
      body: 'Mọi thành viên trong tổ chức sẽ đọc được ghi chú này. Chuyển thành dùng chung?',
      confirm: 'Chuyển thành dùng chung',
      cancel: 'Hủy',
    },
    panel: {
      screen: 'Nhà cung cấp: EVN',
      sub: 'Điện, hóa đơn hằng tháng',
      title: 'Ghi chú',
      pinned: 'Đã ghim',
      shared: 'Dùng chung',
      private: 'Riêng tư',
      notes: [
        { title: 'Hóa đơn điện về trễ, nhắc bên khách ngày 5', pinned: true, shared: true },
        { title: 'Đổi người nhận hóa đơn sang email kế toán', pinned: false, shared: false },
      ],
      paletteLabel: 'Tìm kiếm',
      query: 'hoa don',
      group: 'Ghi chú',
      results: ['Hóa đơn điện về trễ, nhắc bên khách ngày 5', 'Quy trình nhận hóa đơn của khách'],
    },
    handover: {
      title: 'Giao việc này thành việc nhóm',
      hint: 'Mọi thành viên và vị trí nhận việc sẽ thấy tên việc và mô tả này. Chỉnh nhanh trước khi giao.',
      positionLabel: 'Giao cho vị trí',
      position: 'Kế toán trưởng',
      taskLabel: 'Tên việc nhóm',
      task: 'Đối chiếu công nợ Bao Bì Phú Thịnh',
      descLabel: 'Mô tả cho nhóm',
      desc: 'Đối chiếu số dư đến hết 20/10/2026',
      button: 'Giao việc',
    },
    data: {
      title: 'Tải về',
      note: 'Xuất trọn bộ ghi chú và việc cá nhân của bạn bất cứ lúc nào.',
      markdown: 'Tải về Markdown',
      json: 'Tải về JSON',
    },
    meeting: {
      label: 'Một cuộc họp trong Ludy Cộng tác',
      title: 'Họp chốt lịch giao gạo sỉ đợt tháng 10',
      when: '20/10/2026, 14:00 (28 phút)',
      linkedLabel: 'Gắn với',
      linked: 'Khách hàng: Gạo Sạch Miền Tây',
      consentBadge: 'Đã xác nhận đồng ý ghi âm',
      retention: 'Âm thanh mã hóa, giữ 30 ngày',
      draftBadge: `Bản nháp của ${N.gm}, chỉ người ghi thấy`,
      summaryTitle: 'Tóm tắt và quyết định nháp',
      summaryPoints: [
        'Giao 10 tấn gạo ST25 thành hai đợt vào 24/10 và 31/10 tại kho Long An',
        'Kế toán gửi hóa đơn nháp trước mỗi đợt giao 1 ngày để khách đối chiếu',
      ],
      actionsTitle: 'Đầu việc ghi nhận',
      actions: [
        { text: 'Gửi lịch giao hai đợt cho Gạo Sạch Miền Tây', who: 'Chị Hoa, 21/10' },
        { text: 'Kiểm tra hạn mức công nợ trước đợt 2', who: 'Chị Lan, 28/10' },
      ],
      publishButton: 'Chia sẻ cho người dự họp',
      minutesButton: 'Xem biên bản',
    },
  },
} satisfies AppPageCopy & { fragments: object };

export type TeamworkCopy = typeof teamworkVi;
