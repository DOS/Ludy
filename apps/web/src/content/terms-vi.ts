// SPDX-License-Identifier: AGPL-3.0-only
// Terms of Service in Vietnamese (default copy). Version and effective date live in content/site.ts.
import { PRIVACY_OPERATOR } from './site';
import type { TermsCopy } from './terms';

export const termsVi: TermsCopy = {
  meta: {
    title: 'Điều khoản sử dụng | Ludy',
    description:
      `Điều khoản sử dụng Ludy Cloud, tiện ích Ludy cho trình duyệt và điểm cuối MCP từ xa do ${PRIVACY_OPERATOR} vận hành. Quyền sở hữu dữ liệu, ranh giới duyệt AI và cách sử dụng hợp lệ.`,
  },
  ogTitle: 'Điều khoản sử dụng',
  crumbLabel: 'Đường dẫn trang',
  title: 'Điều khoản sử dụng',
  lead: `Trang này nêu các điều khoản khi bạn và tổ chức của bạn sử dụng Ludy Cloud (app.ludy.vn, api.ludy.vn), tiện ích Ludy cho trình duyệt và điểm cuối MCP từ xa do ${PRIVACY_OPERATOR} vận hành.`,
  versionLine: 'Phiên bản 1.0, có hiệu lực từ 15/12/2026.',
  reviewNotice: 'Điều khoản này đang được rà soát và có thể được cập nhật.',
  contentsTitle: 'Nội dung',
  sections: [
    {
      id: 'scope',
      title: 'Phạm vi áp dụng',
      blocks: [
        {
          kind: 'p',
          text: `Ludy Cloud (app.ludy.vn và api.ludy.vn) do ${PRIVACY_OPERATOR} vận hành. Khi tạo tài khoản hoặc sử dụng dịch vụ, bạn đồng ý tuân thủ các điều khoản này thay mặt cho bản thân và tổ chức mà bạn đại diện.`,
        },
        {
          kind: 'p',
          text: 'Ludy là phần mềm mã nguồn mở phát hành theo giấy phép AGPL-3.0. Nếu tổ chức của bạn tự cài đặt Ludy trên máy chủ riêng, việc sử dụng mã nguồn tuân theo giấy phép AGPL-3.0 và tổ chức đó tự chịu trách nhiệm vận hành, bảo mật và tuân thủ pháp luật cho máy chủ của mình.',
        },
      ],
    },
    {
      id: 'accounts',
      title: 'Tài khoản và tổ chức',
      blocks: [
        {
          kind: 'list',
          items: [
            'Bạn chịu trách nhiệm bảo mật thông tin đăng nhập, mật khẩu và phương thức xác thực hai lớp của tài khoản mình.',
            'Chủ sở hữu và quản trị viên của tổ chức quyết định ai được mời vào không gian làm việc, vai trò của từng thành viên và các kết nối bên ngoài (bao gồm lịch, kênh liên lạc và ứng dụng AI kết nối qua MCP).',
            'Bạn cam kết cung cấp thông tin chính xác khi đăng ký và thông báo ngay cho chúng tôi nếu phát hiện truy cập trái phép vào tài khoản.',
          ],
        },
      ],
    },
    {
      id: 'data',
      title: 'Dữ liệu và quyền sở hữu',
      blocks: [
        {
          kind: 'list',
          items: [
            'Tổ chức của bạn giữ toàn quyền sở hữu đối với mọi sổ sách kế toán, hóa đơn, chứng từ, hồ sơ khách hàng, biên bản họp và ghi chú đưa vào Ludy Cloud.',
            'Bạn có thể xuất dữ liệu của tổ chức ra định dạng chuẩn bất cứ lúc nào.',
            'Cách Ludy thu thập, lưu trữ, bảo vệ và xóa dữ liệu cá nhân được mô tả đầy đủ trong Chính sách quyền riêng tư.',
          ],
        },
      ],
    },
    {
      id: 'ai',
      title: 'Tính năng AI và ứng dụng AI kết nối qua MCP',
      blocks: [
        {
          kind: 'list',
          items: [
            'Phần lõi của Ludy hoạt động đầy đủ ngay cả khi tắt AI. Kết quả do AI tạo ra chỉ là bản nháp chưa được kiểm chứng; con người luôn là bên xem xét và bấm duyệt trước khi ghi sổ kế toán, gửi tin nhắn ra ngoài hoặc phát sinh chi tiêu.',
            'Việc kết nối ứng dụng AI bên ngoài (như Claude hoặc ChatGPT) qua điểm cuối MCP và OAuth 2.1 là hoàn toàn tùy chọn và chỉ do chủ sở hữu hoặc quản trị viên tổ chức cấp phép.',
            'Khi bạn cấp phép cho một ứng dụng AI bên ngoài, dữ liệu mà công cụ MCP trả về sẽ rời khỏi Ludy và chịu sự điều chỉnh bởi điều khoản sử dụng cùng chính sách quyền riêng tư của nhà cung cấp AI đó. Bạn có thể thu hồi quyền truy cập ngay lập tức trong Cài đặt Ludy.',
          ],
        },
      ],
    },
    {
      id: 'acceptable-use',
      title: 'Sử dụng hợp lệ',
      blocks: [
        {
          kind: 'list',
          items: [
            'Không sử dụng Ludy Cloud cho hoạt động trái pháp luật, gian lận, gửi thư rác hoặc xâm phạm quyền của người khác.',
            'Không tìm cách vượt qua cơ chế cách ly giữa các tổ chức, xác thực hai lớp, giới hạn tần suất, giới hạn dòng mỗi ngày của MCP hoặc các biện pháp bảo mật khác.',
            'Khi sử dụng tính năng ghi cuộc họp hoặc lưu trữ thông tin liên hệ khách hàng, tổ chức của bạn chịu trách nhiệm thông báo và xin sự đồng ý cần thiết theo quy định pháp luật hiện hành.',
          ],
        },
      ],
    },
    {
      id: 'availability',
      title: 'Dịch vụ, bảo trì và giới hạn trách nhiệm',
      blocks: [
        {
          kind: 'list',
          items: [
            'Ludy Cloud được cung cấp theo nguyên trạng trong quá trình phát triển và vận hành thử nghiệm; chúng tôi có thể bảo trì định kỳ, nâng cấp tính năng hoặc tạm khóa tài khoản gây nguy cơ cho an toàn hệ thống.',
            'Ludy là phần mềm hỗ trợ vận hành doanh nghiệp, không thay thế tư vấn pháp lý, tư vấn thuế hay ý kiến chuyên môn của kế toán viên hành nghề. Tổ chức của bạn chịu trách nhiệm về tính chính xác của tờ khai, chứng từ và quyết định kinh doanh của mình.',
            'Trong phạm vi tối đa pháp luật cho phép, chúng tôi không chịu trách nhiệm đối với thiệt hại gián tiếp hoặc mất mát phát sinh từ quyết định kinh doanh, lỗi của nhà cung cấp bên thứ ba hoặc dữ liệu do ứng dụng AI bên ngoài xử lý sau khi bạn đã cấp phép kết nối.',
          ],
        },
      ],
    },
    {
      id: 'changes',
      title: 'Thay đổi điều khoản và liên hệ',
      blocks: [
        {
          kind: 'p',
          text: 'Điều khoản này đang được rà soát và có thể được cập nhật khi Ludy Cloud bổ sung tính năng hoặc thay đổi quy trình vận hành. Khi có cập nhật, phiên bản và ngày hiệu lực ở đầu trang sẽ đổi theo.',
        },
      ],
    },
  ],
  links: {
    privacyLead: 'Xem thêm cách xử lý dữ liệu cá nhân tại',
    privacyLabel: 'Chính sách quyền riêng tư',
    supportLead: 'Cần trợ giúp kỹ thuật hoặc hướng dẫn kết nối MCP? Xem',
    supportLabel: 'Trang Hỗ trợ',
  },
  contact: { emailLead: 'Câu hỏi về điều khoản sử dụng: gửi email tới' },
};
