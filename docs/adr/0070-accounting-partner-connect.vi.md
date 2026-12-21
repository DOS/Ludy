# 0070. Kết nối Đối tác Kế toán: Giao thức Đồng bộ OAuth 2.1 Mở và Danh bạ Cấu hình Tùy chọn

- Trạng thái: **Đề xuất** (ADR tài liệu Giai đoạn 0 soạn ngày `2026-12-21` cho Epic [#11267](https://github.com/DOS/Ludy/issues/11267); triển khai mã nguồn xếp sau [#11177](https://github.com/DOS/Ludy/issues/11177) và [#11253](https://github.com/DOS/Ludy/issues/11253)).
- Ngày: 2026-12-21
- Người quyết định: Chủ sở hữu (JOY).
- Tham chiếu: [ADR-0070 (tiếng Anh)](0070-accounting-partner-connect.md), [Đặc tả sản phẩm](../plan/accounting-partner-connect.vi.md), [ADR-0007](0007-tenancy-and-context.md), [ADR-0027](0027-oss-core-and-crove-cloud.md), [ADR-0028](0028-identity-sessions-and-revocation.md), [ADR-0030](0030-composition-root.md), [ADR-0032](0032-oauth-authorization-server.md), [DESIGN.md](../../DESIGN.md), [scope.md](../product/scope.md).

## Bối cảnh và vấn đề cần giải quyết

Các doanh nghiệp một người (OPC) và doanh nghiệp vừa và nhỏ (SME) thường làm việc với đơn vị dịch vụ kế toán hoặc đại lý thuế bên ngoài để rà soát sổ sách hàng tháng, nhắc bổ sung hóa đơn thiếu và chuẩn bị hồ sơ quyết toán thuế. Nếu chỉ mời đơn vị kế toán làm thành viên thông thường hoặc xuất tệp thủ công sẽ phát sinh 3 rủi ro lớn:

1. **Quyền quá rộng và khó thu hồi dứt điểm:** Khó giới hạn đúng kỳ rà soát 30 ngày và thiếu nhật ký truy cập API riêng cho đối tác.
2. **Nguy cơ ghi sổ ngầm:** Đối tác cần gửi yêu cầu chứng từ thiếu (Wave 6A `document_request`) và đề xuất bút toán điều chỉnh, nhưng tuyệt đối không được tự ghi thẳng vào sổ cái hay đi vòng qua `Runtime.execute()`.
3. **Ranh giới giữa mã nguồn mở và Ludy Cloud:** Các môi trường vận hành như Ludy Cloud muốn gợi ý đối tác kế toán đã thẩm định, trong khi bản mã nguồn mở `DOS/Ludy` (AGPL-3.0) phải trung lập 100%, chạy độc lập bằng `docker compose up` và không chứa bất kỳ tên thương hiệu hay đường dẫn nội bộ nào bị nhúng cứng.

Ludy đã có sẵn máy chủ ủy quyền OAuth 2.1 nhúng trong `apps/kernel/src/oauth-server.ts` ([ADR-0032](0032-oauth-authorization-server.md)) với đầy đủ PKCE S256, RFC 8707 resource indicators, CIMD, DCR, xoay vòng refresh token, RFC 7009 revocation và trang cấp quyền chính chủ. ADR này quyết định cách mở rộng máy chủ đó cho đối tác kế toán một cách an toàn và tách biệt hoàn toàn.

## Tóm tắt 5 trụ cột quyết định kiến trúc

### 1. Tài nguyên RFC 8707 riêng biệt và 4 phạm vi quyền (Scopes)

- Mở rộng `apps/kernel/src/oauth-server.ts` để đăng ký thêm tài nguyên riêng `${PUBLIC_URL}/partner/v1` (song song với `${PUBLIC_URL}/mcp`), công bố siêu dữ liệu tại `/.well-known/oauth-protected-resource/partner`.
- **Cách ly đối tượng nhận token (`aud`):** Token cấp cho `/partner/v1` không bao giờ gọi được `/mcp` hay `/api`, và ngược lại token MCP hoặc phiên trình duyệt không thể gọi `/partner/v1`. Một lần cấp quyền không được trộn lẫn scope MCP và scope Đối tác.
- **Bốn scope chuẩn:** `finance:partner:read` (đọc sổ sách/chứng từ/ngân hàng/thuế và đồng bộ tăng dần), `finance:partner:dossier` (đọc/xuất Hồ sơ giải trình thuế), `finance:partner:doc-request` (tạo/theo dõi yêu cầu chứng từ Wave 6A), `finance:partner:propose` (gửi bản nháp bút toán và khớp ngân hàng vào Hàng đợi Phê duyệt).

### 2. Bảng cấp quyền theo từng pháp nhân (`ludy_kernel.partner_grant`), có hạn `expires_at` và thu hồi tức thì

- Mỗi cấp quyền gắn chặt đúng một pháp nhân (`org_id`), bật RLS qua `ludy_kernel.apply_tenant_rls`, lưu `expires_at` (`NULL` cho chế độ `Liên tục`, hoặc `now() + 30 ngày` cho chế độ `30 ngày rà soát`), `revoked_at` và `consented_by` (chỉ `owner`/`admin` mới được cấp quyền).
- **Kiểm tra trực tiếp trên Postgres ở mọi yêu cầu và mọi lần làm mới token:** Nếu chủ doanh nghiệp bấm **Thu hồi 1 chạm**, quá hạn `expires_at`, hoặc người cấp quyền không còn là `owner`/`admin` của tổ chức, ngay cả access token JWT ES256 còn dưới 10 phút cũng bị từ chối ngay ở yêu cầu kế tiếp.

### 3. Nhật ký Truy cập Đối tác Bất biến (`ludy_finance.partner_access_audit`)

- Bảng nhật ký chỉ-thêm (append-only) cô lập theo `org_id` + RLS; vai trò ứng dụng chỉ có quyền `SELECT` và `INSERT`, không có `UPDATE`/`DELETE`.
- Mọi lời gọi tới `/partner/v1/*` (thành công hoặc bị từ chối) đều phải ghi nhật ký thành công trước khi trả kết quả HTTP (tương tự cơ chế của `mcp-endpoint.ts`). Không lưu token hay dữ liệu nhạy cảm thô trong nhật ký.

### 4. Danh bạ Đối tác Cấu hình qua `ACCOUNTING_PARTNER_DIRECTORY_JSON`

- Nạp và kiểm duyệt chặt bằng Zod trong `apps/kernel/src/config.ts` (giới hạn tối đa `32 KB`, tối đa `20` đối tác, chỉ nhận URL `https://` công khai hợp lệ, chặn địa chỉ nội bộ/SSRF và giao thức nguy hiểm).
- Khi bỏ trống hoặc cấu hình sai: trả về danh sách rỗng `[]`, ẩn các thẻ gợi ý mà không làm gián đoạn khởi động `docker compose up`, còn tab **Cài đặt -> Đối tác Kế toán** vẫn hoạt động chuẩn OAuth 2.1 cho bất kỳ đối tác nào.
- Ludy Cloud có thể cấu hình danh bạ đối tác đề xuất hoàn toàn qua biến môi trường triển khai mà không để lại bất kỳ chuỗi đối tác cứng nào trong `DOS/Ludy`.

### 5. Hàng rào ghi dữ liệu: Chỉ yêu cầu chứng từ và đề xuất qua Hàng đợi Phê duyệt

- Mọi thao tác ghi từ đối tác đi qua đường ghi duy nhất `Runtime.execute()`.
- `finance:partner:doc-request` chỉ được gọi lệnh tạo yêu cầu chứng từ Wave 6A (`finance.document_request.create`).
- `finance:partner:propose` chỉ được tạo bản nháp ở trạng thái chờ duyệt (`pending_approval`) trong Hàng đợi Phê duyệt sau khi kiểm tra cân bằng Nợ/Có bằng `decimal.js`. Bộ kiểm thử bất biến (`test/invariant/`) sẽ khóa cứng danh sách lệnh được phép để ngăn mọi PR sau này vô tình mở quyền tự ghi sổ cái.

## Phương án đã cân nhắc và từ chối

- **Chỉ mời đối tác làm thành viên thông thường:** Không hỗ trợ đồng bộ phần mềm tự động hai chiều, không có hẹn giờ hết hạn `30 ngày rà soát` và dễ lộ phạm vi ngoài Tài chính.
- **Dùng API key tĩnh:** Thiếu PKCE, thiếu luồng chấp thuận chuẩn và rủi ro lộ khóa cao (trái [ADR-0032](0032-oauth-authorization-server.md)).
- **Nhúng cứng đối tác mặc định trong mã nguồn `DOS/Ludy`:** Vi phạm nguyên tắc độc lập mã nguồn mở AGPL ([AGENTS.md](../../AGENTS.md), [ADR-0027](0027-oss-core-and-crove-cloud.md)).
- **Cho đối tác tự ghi sổ cái không cần duyệt:** Vi phạm bất biến con người phê duyệt tiền và bút toán tài chính ([scope.md](../product/scope.md)).

## Hệ quả và đánh đổi

- **Lợi ích:** Mã nguồn mở `DOS/Ludy` có giao thức kết nối đối tác kế toán chuẩn OAuth 2.1 hoàn toàn trung lập, không thêm container mới; Ludy Cloud có cơ chế cấu hình danh bạ đối tác đề xuất sạch sẽ; doanh nghiệp giữ trọn quyền kiểm soát sổ sách nhờ thu hồi tức thì, hết hạn tự động 30 ngày, Hàng đợi Phê duyệt và Nhật ký bất biến.
- **Đánh đổi:** Việc kiểm tra trực tiếp trạng thái cấp quyền trong Postgres và ghi nhật ký đồng bộ ở mỗi yêu cầu `/partner/v1/*` tốn thêm chi phí truy vấn nhỏ, nhưng hoàn toàn phù hợp với lưu lượng đồng bộ kế toán và tương đồng với tiêu chuẩn bảo mật đang dùng cho `/mcp`. Slice 1 sẽ chạm tệp bảo vệ (`oauth-server.ts`) nên cần đầy đủ quy trình rà soát bảo mật độc lập và rà soát shared-core của Platform PO.
