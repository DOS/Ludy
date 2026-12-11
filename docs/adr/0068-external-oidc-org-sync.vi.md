# 0068. Cổng đồng bộ tổ chức từ OIDC/JWT bên ngoài (không phụ thuộc nhà cung cấp)

- Trạng thái: **Đề xuất** (soạn ngày `2026-12-11` cho Issue [#8026](https://github.com/DOS/Ludy/issues/8026)).
- Ngày: 2026-12-11
- Người quyết định: Chủ sở hữu (JOY).
- Tham chiếu: [ADR-0068 (tiếng Anh)](0068-external-oidc-org-sync.md), [Kế hoạch triển khai oidc-org-sync.md](../plan/oidc-org-sync.md), [ADR-0007](0007-tenancy-and-context.md), [ADR-0028](0028-identity-sessions-and-revocation.md), [scope.md](../product/scope.md).

## Bối cảnh và vấn đề cần giải quyết

Ludy là hệ điều hành doanh nghiệp mã nguồn mở (AGPL) có thể tự vận hành độc lập bằng `docker compose up` mà không cần bất kỳ dịch vụ bên ngoài nào. Hiện tại, Ludy chỉ đồng bộ danh tính cá nhân khi đăng nhập (tài khoản người dùng), còn danh sách công ty/tổ chức và vai trò thành viên phải tạo và mời lại thủ công bên trong Ludy.

Khi triển khai Ludy chung với một hệ thống đăng nhập OIDC bên ngoài (nơi doanh nghiệp đã tạo sẵn tổ chức và phân quyền thành viên), người dùng phải tạo lại tổ chức lần hai và dễ xảy ra lệch quyền khi thay đổi nhân sự. Tuy nhiên, việc đồng bộ phải tuyệt đối không gắn cứng Ludy vào một nhà cung cấp cụ thể và không được làm suy yếu hàng rào bảo mật dữ liệu kế toán.

## Tóm tắt quyết định kiến trúc

1. **Mặc định tắt hoàn toàn (`EXTERNAL_ORG_SYNC_MODE=off`):**
   - Bản tự host (`docker compose up`) hoạt động độc lập 100% như hiện tại, không cần cấu hình thêm và không phụ thuộc hệ thống danh bạ tổ chức bên ngoài.
   - Khi một bản triển khai (hoặc tầng Cloud riêng) chủ động bật `EXTERNAL_ORG_SYNC_MODE=jwt`, Ludy mới kích hoạt đồng bộ tổ chức tức thời (JIT sync).

2. **Chỉ tin cậy thông tin từ thẻ phiên đăng nhập (JWT) đã xác thực chữ ký:**
   - Ludy chỉ đọc danh sách tổ chức (`organizations: [{ id, name, slug, role }]` và `active_org_id` nếu có) từ JWT đã được xác minh chữ ký mật mã tại `apps/kernel/src/auth.ts`.
   - Tuyệt đối không tin cậy header HTTP, cookie, tham số gửi từ trình duyệt chưa xác thực, và không chạy đồng bộ trên token của tiện ích mở rộng trình duyệt (extension token).

3. **Gắn định danh tổ chức bất biến `(external_issuer, external_org_id)`, tuyệt đối không ghép theo đường dẫn `slug`:**
   - Tạo bảng liên kết `ludy_kernel.org_external_link` có cô lập dữ liệu theo từng tổ chức (RLS) và khoá duy nhất trên cặp `(external_issuer, external_org_id)`.
   - Nếu đường dẫn `slug` từ bên ngoài bị trùng với một tổ chức cục bộ khác không cùng mã định danh, Ludy tuyệt đối không ghép đè vào tổ chức đó (chống chiếm quyền theo kiểu đặt trước `slug`), mà tự gắn hậu tố định danh riêng hoặc từ chối an toàn.
   - Trên giao diện Cài đặt, tổ chức đang đồng bộ có nhãn nhận diện rõ ràng và khoá chỉnh sửa `slug` cục bộ để tránh lệch định danh.

4. **Ánh xạ vai trò theo nguyên tắc an toàn mặc định (fail-closed) và bảo vệ quyền tài chính:**
   - Quy đổi cố định: `owner` -> `owner`, `admin` -> `admin`, `member` -> `member`; mọi vai trò lạ hoặc không xác định đều hạ về mức thấp nhất là `viewer` (chỉ xem).
   - Mọi thay đổi tạo tổ chức, cập nhật vai trò hay tạm ngưng thành viên đều đi qua duy nhất `Runtime.execute('kernel.org.sync_external')` và ghi nhật ký kiểm toán (`audit_event`) đầy đủ.
   - Đồng bộ bên ngoài tuyệt đối không tự cấp các vai trò nhạy cảm về phê duyệt hay kế toán (như Kế toán trưởng, Kế toán viên trong `ludy_kernel.role_assignment`); các quyền này vẫn phải do chủ sở hữu xác nhận trực tiếp với xác thực hai lớp (MFA) trong Ludy.

5. **Không bao giờ xoá cứng dữ liệu tài chính/kế toán (bảo đảm lưu trữ 10 năm theo luật Việt Nam):**
   - Khi tổ chức bị xoá hoặc thu hồi quyền từ hệ thống bên ngoài, Ludy chỉ tạm ngưng tư cách thành viên, chuyển liên kết sang trạng thái tạm ngưng (`suspended`) và đưa vào quy trình đóng/lưu trữ chuẩn.
   - Toàn bộ sổ sách kế toán, chứng từ, hoá đơn và nhật ký kiểm toán được giữ nguyên vẹn, không bao giờ bị xoá cứng dây chuyền.

6. **Cổng webhook có chữ ký số tuỳ chọn cho tầng Cloud riêng:**
   - Định nghĩa sẵn giao diện cổng webhook trung lập cho 3 sự kiện chuẩn (`organization.created`, `organization.updated`, `organization.deleted`).
   - Tầng Cloud riêng có thể cắm bộ chuyển đổi xác thực chữ ký vào cổng này để đồng bộ gần như tức thời mà không cần sửa mã nguồn lõi AGPL của Ludy.

## Hệ quả và đánh đổi

- **Lợi ích:** Doanh nghiệp dùng chung hệ thống đăng nhập OIDC không phải tạo lại công ty và mời lại nhân viên thủ công; bản mã nguồn mở tự host giữ nguyên tính độc lập 100%; an toàn tuyệt đối trước lỗi chiếm quyền theo `slug` và tuân thủ quy định lưu trữ chứng từ kế toán 10 năm.
- **Đánh đổi:** Nếu chỉ bật chế độ `jwt` mà không cắm cổng webhook, việc thu hồi quyền hoặc hạ vai trò từ bên ngoài sẽ có hiệu lực ở lần làm mới phiên JWT tiếp theo. Tổ chức đã đồng bộ sẽ không đổi đường dẫn `slug` trực tiếp trong Ludy để giữ thống nhất với danh bạ gốc.
