// SPDX-License-Identifier: AGPL-3.0-only
// Support page in Vietnamese (default copy).
import { PRIVACY_OPERATOR } from './site';
import type { SupportCopy } from './support';

export const supportVi: SupportCopy = {
  meta: {
    title: 'Hỗ trợ | Ludy',
    description:
      `Kênh hỗ trợ người dùng Ludy Cloud do ${PRIVACY_OPERATOR} vận hành: liên hệ email, hướng dẫn kết nối Claude và ChatGPT qua MCP, báo lỗi trên GitHub và báo cáo bảo mật.`,
  },
  ogTitle: 'Hỗ trợ',
  crumbLabel: 'Đường dẫn trang',
  title: 'Hỗ trợ',
  lead: `Cần trợ giúp khi dùng Ludy Cloud, tự cài đặt bản mã nguồn mở, hay kết nối ứng dụng AI như Claude và ChatGPT qua MCP? Trang này gom các kênh hỗ trợ chính thức của ${PRIVACY_OPERATOR}.`,
  contentsTitle: 'Nội dung',
  sections: [
    {
      id: 'contact',
      title: 'Liên hệ hỗ trợ',
      blocks: [
        {
          kind: 'p',
          text: `Đội ngũ vận hành Ludy Cloud (${PRIVACY_OPERATOR}) tiếp nhận yêu cầu hỗ trợ tài khoản, sự cố kỹ thuật, thắc mắc về thanh toán và yêu cầu dữ liệu cá nhân qua email chính thức bên dưới.`,
        },
        {
          kind: 'list',
          items: [
            'Khi gửi yêu cầu, hãy nêu tên tổ chức trong Ludy, thao tác bạn đang thực hiện và thông báo lỗi bạn thấy.',
            'Không bao giờ gửi mật khẩu, mã xác thực hai lớp, mã token hoặc tệp chứng từ thật của khách hàng qua email.',
          ],
        },
      ],
    },
    {
      id: 'mcp',
      title: 'Kết nối Claude, ChatGPT và ứng dụng AI qua MCP',
      blocks: [
        {
          kind: 'p',
          text: 'Chủ sở hữu hoặc quản trị viên tổ chức có thể kết nối Claude, ChatGPT hoặc ứng dụng hỗ trợ MCP khác với điểm cuối MCP từ xa của Ludy qua OAuth 2.1. Phạm vi mặc định là ludy.read (chỉ đọc), kèm các quyền ghi tùy chọn phải tích riêng trên màn hình đồng ý.',
        },
        {
          kind: 'list',
          items: [
            'Ngắt kết nối bất cứ lúc nào trong Ludy tại Cài đặt, mục "Ứng dụng AI đã kết nối"; quyền truy cập dừng ngay lập tức.',
            'Nếu ứng dụng không tìm thấy máy chủ, hãy kiểm tra địa chỉ https công khai tại /.well-known/oauth-protected-resource/mcp.',
            'Chỉ chủ sở hữu hoặc quản trị viên của tổ chức mới cấp phép kết nối cấp công ty; mỗi kết nối mặc định đọc tối đa 2.000 dòng mỗi ngày và cần gia hạn sau tối đa 89 ngày.',
          ],
        },
      ],
      links: [
        {
          kind: 'mcpGuide',
          label: 'Hướng dẫn kết nối Claude và ChatGPT với Ludy (MCP)',
          description: 'Các bước kết nối từng bước, phạm vi quyền và bảng xử lý lỗi thường gặp trên GitHub.',
        },
      ],
    },
    {
      id: 'community',
      title: 'Báo lỗi, mã nguồn mở và bảo mật',
      blocks: [
        {
          kind: 'p',
          text: 'Ludy là phần mềm mã nguồn mở theo giấy phép AGPL-3.0. Bạn có thể theo dõi tiến độ, báo lỗi sản phẩm, xem tài liệu tự cài đặt hoặc báo cáo lỗ hổng bảo mật qua các kênh dưới đây.',
        },
      ],
      links: [
        {
          kind: 'githubIssues',
          label: 'Báo lỗi và đề xuất trên GitHub Issues',
          description: 'Mở issue công khai cho lỗi phần mềm hoặc câu hỏi về bản tự host.',
        },
        {
          kind: 'docs',
          label: 'Tài liệu mã nguồn mở và tự cài đặt',
          description: 'Hướng dẫn chạy Ludy với docker compose up và tài liệu kiến trúc.',
        },
        {
          kind: 'security',
          label: 'Chính sách bảo mật và báo cáo lỗ hổng (SECURITY.md)',
          description: 'Cách báo cáo lỗ hổng bảo mật riêng tư thay vì mở issue công khai.',
        },
      ],
    },
    {
      id: 'legal',
      title: 'Tài liệu pháp lý',
      blocks: [
        {
          kind: 'p',
          text: 'Xem chi tiết cách Ludy bảo vệ dữ liệu và các điều khoản sử dụng dịch vụ tại hai trang pháp lý công khai.',
        },
      ],
      links: [
        {
          kind: 'privacy',
          label: 'Chính sách quyền riêng tư',
          description: 'Dữ liệu nào được xử lý bởi tiện ích trình duyệt, Ludy Cloud và ứng dụng AI kết nối qua MCP.',
        },
        {
          kind: 'terms',
          label: 'Điều khoản sử dụng',
          description: 'Quyền sở hữu dữ liệu, ranh giới duyệt của con người với AI và điều kiện sử dụng Ludy Cloud.',
        },
      ],
    },
  ],
  contact: { emailLead: 'Email hỗ trợ trực tiếp:' },
};
