# Kết nối Đối tác Kế toán (Accounting Partner Connect): Bản Đặc tả Sản phẩm

> **Trạng thái: Đề xuất (Giai đoạn 0 - Đặc tả tài liệu).** Ngày: 2026-12-21.
> Epic theo dõi: [#11267](https://github.com/DOS/Ludy/issues/11267).
> Thứ tự triển khai: Xếp sau [#11177](https://github.com/DOS/Ludy/issues/11177) (Tài chính Đa tiền tệ Quốc tế) và [#11253](https://github.com/DOS/Ludy/issues/11253) (Chuẩn mực Kế toán Quốc tế).
> Nhóm: `line:accounting`, `priority:P2`.
>
> Xây dựng dựa trên [scope.md](../product/scope.md), [DESIGN.md](../../DESIGN.md) (Mục 1.1: Vy là giao diện hội thoại duy nhất), [AGENTS.md](../../AGENTS.md), [ADR-0007](../adr/0007-tenancy-and-context.md), [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md), [ADR-0032](../adr/0032-oauth-authorization-server.md), và [ADR-0070](../adr/0070-accounting-partner-connect.vi.md).
> Bản tiếng Anh: [accounting-partner-connect.md](accounting-partner-connect.md).

---

## 1. Mục tiêu, Sự phù hợp với OPC/SME và Giới hạn

### 1.1 Mục tiêu Sản phẩm

Cung cấp giao thức mở, trung lập nhà cung cấp mang tên **Accounting Partner Connect** trong mã nguồn mở `DOS/Ludy` (AGPL-3.0) để doanh nghiệp một người (OPC) và doanh nghiệp vừa và nhỏ (SME) có thể ủy quyền an toàn cho công ty dịch vụ kế toán hoặc đại lý thuế bên ngoài thực hiện 3 việc:

1. Xem sổ sách theo đúng một pháp nhân (`org_id`): chứng từ, sao kê ngân hàng, bảng cân đối phát sinh, bản chụp thuế GTGT/TNDN và bộ hồ sơ giải trình thuế (Tax-Audit Dossier).
2. Gửi yêu cầu bổ sung chứng từ thiếu (Wave 6A `document_request`) trực tiếp vào màn hình Tài chính của doanh nghiệp.
3. Gửi đề xuất bút toán điều chỉnh hoặc khớp sao kê ngân hàng dạng bản nháp vào **Hàng đợi Phê duyệt (Approval Queue)** sẵn có của Ludy để chủ doanh nghiệp xem và duyệt.

Mọi kết nối đều chạy trên OAuth 2.1 (mở rộng `apps/kernel/src/oauth-server.ts`) với quyền gắn chặt theo một pháp nhân (`org_id`), chọn từng nhóm quyền chi tiết, chọn thời hạn (`30 ngày rà soát` hoặc `liên tục`), nút **Thu hồi ngay 1 chạm** và **Nhật ký Truy cập bất biến (Access Audit Log)**.

### 1.2 Tách biệt Nghiêm ngặt giữa Mã nguồn mở (AGPL) và Ludy Cloud

Bản mã nguồn mở `DOS/Ludy` phải chạy độc lập 100% bằng `docker compose up` không cần bất kỳ dịch vụ nào của DOS ([AGENTS.md](../../AGENTS.md), [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md)).

- **Không nhúng cứng bất kỳ đối tác nào trong `DOS/Ludy`:** Mã nguồn, migration, schema và bộ kiểm thử của `DOS/Ludy` tuyệt đối không chứa tên đối tác, logo, thương hiệu hay địa chỉ nội bộ cứng.
- **Danh bạ đối tác cấu hình khi chạy (`ACCOUNTING_PARTNER_DIRECTORY_JSON`):** Môi trường triển khai (như Ludy Cloud hoặc đơn vị tự host) có thể tùy chọn truyền danh sách đối tác kế toán đề xuất qua biến môi trường `ACCOUNTING_PARTNER_DIRECTORY_JSON`.
- **Hạ cấp êm khi bỏ trống:** Khi `ACCOUNTING_PARTNER_DIRECTORY_JSON` không được thiết lập, rỗng hoặc sai định dạng, các thẻ gợi ý kết nối sẽ tự ẩn hoàn toàn, còn luồng kết nối OAuth 2.1 chuẩn trong **Cài đặt -> Đối tác Kế toán** vẫn hoạt động bình thường.

### 1.3 Tiêu chí AI-First cho OPC/SME

| Tiêu chí | Yêu cầu | Cách Accounting Partner Connect đáp ứng |
| --- | --- | --- |
| **1. Phù hợp** | Phục vụ công việc OPC/SME làm ít nhất mỗi tháng | Phần lớn OPC/SME hàng tháng đều cần gửi chứng từ, sao kê ngân hàng và hồ sơ quyết toán cho dịch vụ kế toán hoặc đại lý thuế. |
| **2. Cốt lõi nhỏ gọn** | Một người dùng ngay được với mặc định, không cần cấu hình phức tạp | Chủ doanh nghiệp hoàn tất cấp quyền OAuth 4 bước trong dưới 1 phút với mặc định an toàn (`finance:partner:read`, tùy chọn hạn `30 ngày rà soát`) và thu hồi chỉ với 1 chạm. |
| **3. Có phần AI rõ ràng** | Nêu rõ vai trò AI, chạy tốt khi tắt AI | Đồng nghiệp vận hành Ly (`finance`) chuẩn bị ngữ cảnh đối chiếu, kiểm tra sức khỏe sổ sách và mức độ sẵn sàng hồ sơ giải trình thuế ngay trên màn hình Tài chính và Hàng đợi Phê duyệt; Vy (`gm`) là giao diện hỏi đáp và giao việc duy nhất. Toàn bộ kết nối đối tác, đồng bộ dữ liệu, yêu cầu chứng từ và phê duyệt chạy 100% ổn định ngay cả khi tắt AI. |
| **4. Con người duyệt** | Con người duyệt tiền, tin nhắn và chi tiêu | Đối tác bên ngoài không bao giờ được tự ghi sổ cái, khóa kỳ hay chi tiền. Mọi đề xuất bút toán hoặc khớp ngân hàng đều vào Hàng đợi Phê duyệt dạng dữ liệu chưa tin cậy, chờ chủ doanh nghiệp hoặc quản trị viên duyệt. |
| **5. Bảo mật tương xứng** | Cách ly tổ chức, RLS, xác thực và tự host AGPL | Khóa chặt theo một `org_id` + RLS (`ludy_kernel.apply_tenant_rls`), tách biệt đối tượng nhận token theo RFC 8707 (`/partner/v1` tách hoàn toàn khỏi `/mcp` và `/api`), kiểm tra trực tiếp trạng thái cấp quyền trong DB ở mọi yêu cầu, thu hồi tức thì, nhật ký bất biến, không phụ thuộc DOS. |

### 1.4 Các giới hạn (Non-Goals)

- **Không cho đối tác tự hạch toán ngầm:** Token đối tác không bao giờ gọi trực tiếp lệnh ghi sổ cái hay khóa kỳ.
- **Không xây dựng bảng điều khiển đa khách hàng cho đại lý trong `DOS/Ludy`:** Mỗi cấp quyền OAuth chỉ gắn đúng một `org_id`. Phần mềm quản lý nhiều khách hàng thuộc về hệ thống riêng của công ty kế toán.
- **Không nhúng cứng mã kết nối riêng cho từng hãng trong `DOS/Ludy`:** Danh bạ đối tác đề xuất chỉ đi qua biến môi trường `ACCOUNTING_PARTNER_DIRECTORY_JSON`.
- **Không thêm khung chat riêng cho Ly hay nút `"Hỏi Ly"`:** Vy là giao diện hội thoại duy nhất ([DESIGN.md](../../DESIGN.md) Mục 1.1).

---

## 2. Danh bạ Đối tác Cấu hình qua Biến Môi trường (`ACCOUNTING_PARTNER_DIRECTORY_JSON`)

### 2.1 Cấu trúc JSON

Hệ thống triển khai có thể đặt `ACCOUNTING_PARTNER_DIRECTORY_JSON` trên máy chủ API kernel. Kernel kiểm duyệt dữ liệu bằng schema Zod chặt chẽ khi khởi động và chỉ trả về các trường công khai đã làm sạch cho thành viên đã đăng nhập qua `GET /api/finance/partner-directory`.

Các trường chính của mỗi đối tác gồm: `id`, `name`, `tagline`, `description`, `logoUrl`, `websiteUrl`, `privacyUrl`, `supportUrl`, `oauthClientId`, `authorizeInitiateUrl`, `localizationPacks` (ví dụ `["vn"]`), `countryCodes`, `recommendedScopes`, `defaultDuration` (`"30d"` hoặc `"continuous"`), và `recommended` (`true`/`false`).

### 2.2 Quy tắc Kiểm duyệt và Hạ cấp An toàn

- **Giới hạn kích thước:** Tối đa `32 KB` cho toàn bộ chuỗi JSON và tối đa `20` đối tác.
- **Chỉ chấp nhận URL HTTPS hợp lệ:** Mọi đường dẫn (`logoUrl`, `websiteUrl`, `privacyUrl`, `supportUrl`, `authorizeInitiateUrl` và `oauthClientId` dạng URL) phải dùng `https://`, không chứa thông tin đăng nhập, từ chối `javascript:`, `data:`, `http:`, địa chỉ nội bộ (`localhost`, `127.0.0.1`, `[::1]`, dải mạng nội bộ RFC 1918 và link-local).
- **Không làm hỏng tự host:** Nếu bỏ trống hoặc JSON lỗi, kernel ghi cảnh báo rõ ràng (không dừng khởi động) và trả về danh sách rỗng `[]`, giúp thẻ gợi ý ẩn gọn trong khi luồng kết nối OAuth 2.1 chuẩn ở Cài đặt vẫn hoạt động bình thường.
- **Ví dụ trên Ludy Cloud:** Môi trường vận hành như Ludy Cloud có thể cấu hình danh bạ đối tác đã thẩm định (gắn cờ `"recommended": true` theo gói bản địa hóa) hoàn toàn qua cấu hình môi trường mà không cần ghi bất kỳ tên đơn vị nào vào mã nguồn mở `DOS/Ludy`.

---

## 3. Ba Điểm chạm Khám phá Theo Ngữ cảnh, Không Gây Phiền

Thẻ gợi ý đối tác **chỉ hiển thị** khi thỏa cả 3 điều kiện:
1. `ACCOUNTING_PARTNER_DIRECTORY_JSON` có ít nhất một đối tác phù hợp với `localizationPack` / `countryCode` của tổ chức;
2. Tổ chức hiện **chưa có** đối tác kế toán nào đang hoạt động;
3. Người xem có vai trò `owner` hoặc `admin`.

### Điểm chạm 1: Thẻ Thiết lập Tài chính Lần đầu (móc nối `#11253`)

- **Vị trí:** Luồng thiết lập chuẩn mực kế toán / hệ thống tài khoản lần đầu của `#11253`.
- **Trải nghiệm:** Đưa ra 2 lựa chọn rõ ràng ngang hàng:
  - **Tự vận hành cùng Ly:** Doanh nghiệp tự chạy sổ sách với Ly hỗ trợ chuẩn bị đối chiếu và đề xuất trên màn hình Tài chính cùng Hàng đợi Phê duyệt.
  - **Kết nối Đối tác Kế toán:** Cấp quyền cho đối tác kế toán để rà soát sổ sách, yêu cầu chứng từ thiếu và gửi bút toán điều chỉnh dạng nháp.
- Có thể bỏ qua trong 1 chạm mà không cản trở việc thiết lập Tài chính.

### Điểm chạm 2: Thẻ Sẵn sàng Khóa sổ Cuối tháng / Hồ sơ Giải trình Thuế (Tax-Audit Dossier)

- **Vị trí:** Màn hình Khóa sổ cuối tháng và mức độ sẵn sàng Hồ sơ giải trình thuế.
- **Trải nghiệm:** Nút 1 chạm (**"Chia sẻ hồ sơ với đối tác kế toán"**) mở sẵn luồng cấp quyền với mặc định an toàn nhất: chỉ chọn sẵn `finance:partner:read` + `finance:partner:dossier` và thời hạn `30 ngày rà soát`.

### Điểm chạm 3: Cài đặt -> Tab Đối tác Kế toán (Settings -> Accounting Partner)

- **Vị trí:** Luôn hiển thị với `owner`/`admin` kể cả khi không cấu hình `ACCOUNTING_PARTNER_DIRECTORY_JSON`.
- **Chức năng:**
  - Xem danh sách đối tác đang kết nối (tên, nhãn xác thực từ danh bạ hay tự khai báo, các quyền đã cấp, pháp nhân `org_id`, ngày hết hạn `expires_at` hoặc `Liên tục`, lần truy cập gần nhất) kèm nút **Thu hồi ngay 1 chạm**.
  - Kết nối đối tác từ danh bạ (nếu có) hoặc kết nối bất kỳ phần mềm kế toán chuẩn OAuth 2.1 nào qua siêu dữ liệu công khai (`/.well-known/oauth-protected-resource/partner` và `/.well-known/oauth-authorization-server`).
  - Tra cứu **Nhật ký Truy cập bất biến** (lọc theo đối tác, phạm vi quyền, mã trạng thái, ngày) và xuất tệp đối chiếu.

---

## 4. Luồng Cấp quyền OAuth 2.1 Gắn Pháp nhân gồm 4 Bước

Mở rộng trực tiếp máy chủ ủy quyền OAuth 2.1 có sẵn trong `apps/kernel/src/oauth-server.ts` ([ADR-0032](../adr/0032-oauth-authorization-server.md)) với trang chấp thuận chính chủ trên ứng dụng web (`/oauth/interaction/:uid`).

### 4.1 Bốn Phạm vi Quyền (Scopes)

| Phạm vi (Scope) | Loại quyền | Khả năng | Mặc định khi cấp quyền |
| --- | --- | --- | --- |
| `finance:partner:read` | Chỉ đọc | Đọc chứng từ, hóa đơn, sao kê ngân hàng, bảng cân đối phát sinh, bản chụp thuế GTGT/TNDN và con trỏ đồng bộ tăng dần. | Bắt buộc cơ bản |
| `finance:partner:dossier` | Chỉ đọc | Đọc và xuất bộ Hồ sơ giải trình thuế (Tax-Audit Dossier) cùng bảng kê chứng từ đính kèm. | Tự chọn bật (tắt sẵn; chỉ bật sẵn khi mở từ Điểm chạm 2) |
| `finance:partner:doc-request` | Yêu cầu chứng từ | Tạo và theo dõi yêu cầu chứng từ thiếu Wave 6A (`document_request`) qua `Runtime.execute()`. | Tự chọn bật (tắt sẵn) |
| `finance:partner:propose` | Chỉ đề xuất | Gửi bản nháp bút toán và đề xuất khớp ngân hàng vào Hàng đợi Phê duyệt (`pending_approval`). Tuyệt đối không tự ghi sổ. | Tự chọn bật (tắt sẵn) |

### 4.2 Quy trình 4 Bước

1. **Bước 1 - Chọn Pháp nhân (`org_id`):** Chủ doanh nghiệp hoặc quản trị viên chọn đúng một tổ chức (`org_id`). Thành viên thường không được cấp quyền.
2. **Bước 2 - Xem và Bật/Tắt Phạm vi Quyền:** Giải thích rõ từng quyền bằng tiếng Việt/tiếng Anh dễ hiểu; người dùng có thể thu hẹp quyền thấp hơn mức đối tác yêu cầu.
3. **Bước 3 - Chọn Thời hạn Truy cập:**
   - **`30 ngày rà soát` (Khuyên dùng cho rà soát/quyết toán):** Đặt `expires_at = now() + 30 ngày`, tự động hết hiệu lực sau 30 ngày và không thể làm mới quá hạn này.
   - **`Liên tục`:** Đặt `expires_at = NULL`, duy trì cho tới khi người dùng bấm Thu hồi (vẫn áp dụng cơ chế xoay vòng refresh token 30 ngày và kiểm tra vai trò trực tiếp).
4. **Bước 4 - Xác nhận & Cấp quyền:** Hiển thị tóm tắt tên đối tác (ghi rõ là tự khai báo nếu không nằm trong danh bạ triển khai), tên miền chuyển hướng, pháp nhân, danh sách quyền và thời hạn. Xác nhận sẽ tạo bản ghi cấp quyền qua `Runtime.execute()` và hoàn tất luồng OAuth PKCE S256.

### 4.3 Thu hồi Tức thì 1 Chạm và Nhật ký Truy cập Bất biến

- **Thu hồi tức thì:** Bấm **Thu hồi** sẽ ghi `revoked_at = now()` qua `Runtime.execute()` và hủy toàn bộ token trong `oidc-provider`. Do mọi lệnh gọi tới `/partner/v1/*` đều kiểm tra trạng thái cấp quyền trực tiếp trong Postgres trước khi chạy, ngay cả access token JWT ES256 còn thời hạn dưới 10 phút cũng bị chặn ngay lập tức (`401 invalid_token`) ở yêu cầu tiếp theo.
- **Nhật ký truy cập bất biến:** Mọi yêu cầu tới `/partner/v1/*` (thành công lẫn bị từ chối) đều được ghi vào bảng nhật ký chỉ-thêm (`org_id`, `grant_id`, `client_id`, `scope_used`, `http_method`, `endpoint`, `http_status`, `created_at`) trước khi trả kết quả HTTP; vai trò ứng dụng không có quyền sửa hay xóa.

---

## 5. Giao diện Đồng bộ Hai chiều Đọc / Đề xuất (`/partner/v1`)

Mọi điểm cuối nằm dưới tài nguyên RFC 8707 riêng biệt `${PUBLIC_URL}/partner/v1`. Mọi số tiền được lưu kiểu `NUMERIC` trong SQL và truyền dạng chuỗi thập phân (decimal string) trong JSON/TypeScript.

- **Chiều Ludy -> Đối tác (Chỉ đọc):**
  - `GET /partner/v1/org`: Hồ sơ pháp nhân (`org_id`, quốc gia, gói bản địa hóa, tiền tệ gốc, chuẩn mực kế toán).
  - `GET /partner/v1/ledger/trial-balance`: Bảng cân đối phát sinh theo kỳ.
  - `GET /partner/v1/vouchers`, `GET /partner/v1/bank-lines`, `GET /partner/v1/tax/snapshots`: Chứng từ, sao kê ngân hàng và bản chụp thuế theo phân trang giới hạn.
  - `GET /partner/v1/sync/delta`: Đồng bộ tăng dần bằng con trỏ đơn điệu (`cursor`) giúp đối tác chỉ lấy phần thay đổi mới.
  - `GET /partner/v1/dossiers`: Danh sách và bản kê tải xuống bộ Hồ sơ giải trình thuế (`finance:partner:dossier`).
- **Chiều Đối tác -> Ludy (Chỉ yêu cầu & đề xuất):**
  - `POST /partner/v1/document-requests` & `GET /partner/v1/document-requests`: Tạo và theo dõi yêu cầu chứng từ Wave 6A qua `Runtime.execute()` (bắt buộc có khóa chống trùng lặp `Idempotency-Key`).
  - `POST /partner/v1/proposals/journal` & `POST /partner/v1/proposals/reconciliation` & `GET /partner/v1/proposals`: Kiểm tra cân bằng Nợ/Có bằng `decimal.js`, kiểm tra tài khoản và kỳ mở rồi đưa bản nháp vào **Hàng đợi Phê duyệt** qua `Runtime.execute()`. Không bao giờ tự ghi sổ cái.

---

## 6. Bất biến Nghiệp vụ, Khả năng Tiếp cận và Khả năng Chạy khi Tắt AI

- **Chính sách chỉ dùng Vy:** Không tạo nút `"Hỏi Ly"` hay khung chat riêng cho Ly. Đề xuất của đối tác xuất hiện trong màn hình Tài chính và Hàng đợi Phê duyệt; người dùng hỏi đáp qua Vy.
- **Tương đương 100% khi tắt AI:** Toàn bộ luồng cấp quyền, đồng bộ, yêu cầu chứng từ, gửi đề xuất, duyệt, thu hồi và xem nhật ký hoạt động không phụ thuộc AI.
- **An toàn tiền tệ:** SQL `NUMERIC`, chuỗi thập phân trong JSON/TS, tính toán qua `decimal.js`.
- **Tiếp cận & Di động:** Điều hướng bàn phím đầy đủ, nhãn ARIA, quản lý tiêu điểm hộp thoại, tương phản WCAG AA và vùng chạm tối thiểu `44 px` trên điện thoại.

---

## 7. Lộ trình Triển khai 4 Giai đoạn (4 Slices)

Triển khai sau khi `#11177` và `#11253` được merge vào `dev`:

1. **Slice 1:** Mở rộng `apps/kernel/src/oauth-server.ts` cho tài nguyên `${PUBLIC_URL}/partner/v1`, 4 scope `finance:partner:*`, `expires_at`, thu hồi tức thì và migration cho bảng cấp quyền + nhật ký truy cập bất biến (kiểm duyệt protected-path và shared-core).
2. **Slice 2:** Xây dựng các điểm cuối đồng bộ hai chiều `/partner/v1/*` đi qua `Runtime.execute()` và Hàng đợi Phê duyệt.
3. **Slice 3:** Bộ nạp và kiểm duyệt `ACCOUNTING_PARTNER_DIRECTORY_JSON`, tab Cài đặt -> Đối tác Kế toán, luồng cấp quyền 4 bước, nút Thu hồi 1 chạm và trình xem Nhật ký truy cập (đầy đủ `en`/`vi` và a11y di động 44 px).
4. **Slice 4:** Hai điểm chạm theo ngữ cảnh trên Thẻ Thiết lập Tài chính lần đầu (`#11253`) và Thẻ Sẵn sàng Khóa sổ Cuối tháng / Hồ sơ Giải trình Thuế.
