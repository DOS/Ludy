# Global Mode v1 (`ludy.so`): Bản Đặc tả Thiết kế

> **Trạng thái: Đã duyệt (Quyết định của Owner ngày 2026-12-21).** Ngày: 2026-12-21.
> Các issue theo dõi: [#11155](https://github.com/DOS/Ludy/issues/11155) (Slice 1), [#11156](https://github.com/DOS/Ludy/issues/11156) (Slice 2), [#11157](https://github.com/DOS/Ludy/issues/11157) (Slice 3), [#11158](https://github.com/DOS/Ludy/issues/11158) (Slice 4).
> Nhóm: `line:platform`, `priority:P1`.
>
> Xây dựng dựa trên [scope.md](../product/scope.md) (Tiêu chí AI-first cho OPC/SME, cập nhật ngày 2026-12-21), [DESIGN.md](../../DESIGN.md) (Mục 1.1 về chính sách chỉ dùng Vy), và [deploy.md](../runbooks/deploy.md).
> Bản tiếng Anh: [global-mode-v1.md](global-mode-v1.md).

---

## 1. Mục tiêu, Sự phù hợp với OPC/SME và Các giới hạn

### 1.1 Mục tiêu Sản phẩm

Mở khóa **Global Mode v1** (`ludy.so`, `app.ludy.so`, `api.ludy.so`) song song với chế độ Việt Nam mặc định (`ludy.vn`, `app.ludy.vn`, `api.ludy.vn`) trên cùng một mã nguồn mở và cùng một hệ thống triển khai.

- **Chế độ Việt Nam (`localization_pack = 'vn'`):** Không gây hồi quy. Toàn bộ tổ chức hiện tại giữ nguyên `country_code = 'VN'`, `localization_pack = 'vn'`, và `base_currency = 'VND'`, giữ đầy đủ kế toán thuế theo quy định Việt Nam, hóa đơn điện tử, kê khai thuế và bảng lương BHXH/TNCN.
- **Chế độ Quốc tế (`localization_pack = 'global'`):** Các doanh nghiệp một người (OPC) và doanh nghiệp vừa và nhỏ (SME) quốc tế sử dụng đầy đủ toàn bộ ứng dụng vận hành (Vy, Messenger, Teamwork, CRM, Marketing, eSign, Analytics) cùng Tài chính Đa tiền tệ cốt lõi (Core Multi-Currency Finance) và Nhân sự cốt lõi (Core HR), đồng thời ẩn các mục kê khai thuế và bảo hiểm riêng của Việt Nam cho đến khi xây dựng gói bản địa hóa từng quốc gia theo nhu cầu thực tế của khách hàng.

### 1.2 Tiêu chí AI-First cho OPC/SME

| Tiêu chí | Yêu cầu | Cách Global Mode v1 đáp ứng |
| --- | --- | --- |
| **1. Phù hợp** | Phục vụ công việc OPC/SME làm ít nhất mỗi tháng | Giúp OPC và SME quốc tế vận hành công việc hàng ngày, tài chính đa tiền tệ và nhân sự cốt lõi mà không bị vướng các quy định thuế riêng của Việt Nam. |
| **2. Cốt lõi nhỏ gọn** | Một người có thể dùng ngay với mặc định, không cần cấu hình phức tạp | Khi truy cập `app.ludy.so` (hoặc `?region=global`), hệ thống chọn sẵn Global + USD và không hỏi mã số thuế (MST) hay kỳ kê khai VAT Việt Nam. |
| **3. Có phần AI rõ ràng** | Nêu rõ hành động của AI, chạy tốt khi tắt AI | Vy nhận `countryCode`, `localizationPack`, và `baseCurrency` trong ngữ cảnh tổ chức để trả lời đúng đơn vị tiền tệ và không trích dẫn thông tư thuế Việt Nam cho tổ chức Global. Mọi lệnh gọi AI đi qua bộ đếm ngân sách; toàn bộ tính năng lõi vẫn hoạt động khi tắt AI. |
| **4. Con người duyệt** | Con người duyệt chi tiền, tin nhắn, ngân sách | Không thay đổi. Mọi ghi dữ liệu đi qua `Runtime.execute()`, đầu ra AI luôn được xem là dữ liệu chưa tin cậy, con người duyệt các bước phát sinh tiền, tin nhắn và chi tiêu. |
| **5. Bảo mật tương xứng** | Cách ly dữ liệu, RLS, xác thực và tự host AGPL | Giữ nguyên cách ly `org_id` + RLS, kiểm tra nghiêm ngặt danh sách nguồn gốc hợp lệ (`APP_URL_ALIASES` + `CORS_ALLOWED_ORIGINS` khi khởi động), giữ nguyên `PUBLIC_URL` cho OAuth/MCP, và chạy được bằng `docker compose up` không phụ thuộc dịch vụ DOS. |

### 1.3 Các giới hạn (Non-Goals)

- **Không làm gói thuế/lương nước ngoài trong v1:** Không xây dựng tờ khai thuế Mỹ (IRS), EU VAT, Anh (HMRC) hay Singapore (IRAS) trong v1. Các gói bản địa hóa theo quốc gia sẽ được mở rộng sau khi có nhu cầu thực tế từ khách hàng.
- **Không làm hợp nhất đa pháp nhân hoặc tách hệ thống backend riêng:** Chế độ Global và Việt Nam dùng chung kernel, cơ sở dữ liệu, bản build ứng dụng web và website giới thiệu.
- **Không thêm khung chat AI riêng cho từng ứng dụng:** Vy vẫn là giao diện hỏi đáp và giao việc duy nhất cho người dùng (`DESIGN.md` Mục 1.1).
- **Không tự ý thay đổi hạ tầng Production trong PR mã nguồn:** Mọi thay đổi DNS Cloudflare, tên miền/biến môi trường Vercel, ánh xạ tên miền Cloud Run hoặc OAuth redirect URI trên DOS ID đều phải chờ chủ sở hữu (Owner) duyệt từng bước theo runbook.

---

## 2. Bốn Giai đoạn Triển khai (4 Slices)

Global Mode v1 được chia thành 4 phần độc lập rõ ràng, gắn với 4 issue trên GitHub:

### Slice 1: Khởi tạo Tổ chức theo Quốc gia, Gói bản địa hóa và Tiền tệ gốc ([#11155](https://github.com/DOS/Ludy/issues/11155))

- **Migration cơ sở dữ liệu:** Thêm migration tiến (idempotent) trên bảng `ludy_kernel.tenant`:
  - `country_code text NOT NULL DEFAULT 'VN'` kèm ràng buộc `CHECK (country_code ~ '^[A-Z]{2}$')` (mã quốc gia ISO 3166-1 alpha-2 viết hoa).
  - `localization_pack text NOT NULL DEFAULT 'vn'` kèm ràng buộc `CHECK (localization_pack IN ('vn', 'global'))`.
  - Mọi tổ chức hiện có giữ nguyên mặc định `country_code = 'VN'`, `localization_pack = 'vn'`, và `base_currency = 'VND'`.
  - Mọi hàm SQL có chỉnh sửa đều đặt `search_path = pg_catalog, pg_temp`.
- **Kiểu dữ liệu DB & hợp đồng Kernel:** Bổ sung `countryCode`, `localizationPack`, và `baseCurrency` trong `packages/db/src/schema.ts`, `packages/db/src/generated/database.ts`, `packages/db/test/check-unions.db.test.ts`, `packages/kernel-contract`, `kernel.org.create`, `kernel.org.update`, `my_orgs`, và dữ liệu khởi tạo phiên (session bootstrap DTOs). Kiểm tra hợp lệ `baseCurrency` theo bảng `ludy_kernel.currency` / danh sách cho phép.
- **Giao diện Tạo Tổ chức & Cài đặt Tổ chức (`apps/app`):**
  - Cho phép chọn Khu vực/Gói (Việt Nam hoặc Global / Quốc tế), Quốc gia, và Tiền tệ gốc (USD, EUR, GBP, SGD, AUD, JPY, VND và các loại tiền tệ được hỗ trợ).
  - Khi `localizationPack === 'global'`, không hiển thị và không bắt buộc nhập mã số thuế Việt Nam (MST) hay kỳ kê khai VAT khi tạo mới hoặc chỉnh sửa tổ chức.
  - Khi người dùng mở `app.ludy.so` hoặc có tham số `?region=global`, chọn sẵn Global + USD làm mặc định nhưng vẫn cho phép chuyển về Việt Nam.
  - Kiểm soát quyền owner/admin khi gọi `kernel.org.update`, đảm bảo khả năng tiếp cận (vùng chạm >= 44px trên di động) và đầy đủ bản dịch tiếng Anh + tiếng Việt.

### Slice 2: Ẩn/Hiện Giao diện Bản địa hóa & Định dạng Tiền tệ trên Mobile ([#11156](https://github.com/DOS/Ludy/issues/11156))

Phụ thuộc Slice 1 (`#11155`) được merge vào `dev`.

- **Hàm kiểm tra chuẩn duy nhất:** Bổ sung và xuất các hàm `isVietnamPack(org)` và `isGlobalPack(org)` trong `@ludy/kernel-contract`.
- **Ứng dụng vận hành (bật 100% cho tổ chức Global):** Vy, Messenger, Teamwork (Dự án, Công việc, Ghi chú, Cuộc họp, Lịch), CRM, Marketing (Mạng xã hội, Quảng cáo, Email), eSign, Analytics.
- **Phân quyền hiển thị Tài chính (`localizationPack === 'global'`):**
  - Giữ đầy đủ Tài chính Đa tiền tệ cốt lõi: Tổng quan, Ngân hàng & Tiền mặt, Hóa đơn/Bán hàng, Hóa đơn mua vào, Chi phí, Đối tác, Tỷ giá & Đánh giá lại chênh lệch tỷ giá, Ngân sách, Dòng tiền, Sổ cái/Báo cáo cốt lõi.
  - Ẩn các tab và tiện ích thuế/quy định riêng của Việt Nam: tờ khai GTGT/VAT, TNCN/PIT, TNDN/CIT, thuế nhà thầu (FCT), hóa đơn điện tử CQT/GDT, gói sổ sách TT58/TT99/TT133, Lịch thuế Việt Nam, thu hộ VietQR/Tingee, đồng bộ MISA AMIS.
  - Bảo vệ đường dẫn trực tiếp: nếu tổ chức Global mở trực tiếp URL của tính năng thuế Việt Nam, hiển thị trạng thái trống lịch sự thay vì lỗi.
  - Hiển thị ghi chú ngắn gọn, không gây phiền: Tài chính Đa tiền tệ cốt lõi đang hoạt động và các gói thuế địa phương sẽ được bổ sung theo nhu cầu từng quốc gia.
- **Phân quyền hiển thị Nhân sự (`localizationPack === 'global'`):**
  - Giữ đầy đủ Nhân sự cốt lõi: Danh bạ nhân sự, Nghỉ phép, Chấm công, Hợp đồng/eSign, Đề nghị thanh toán chi phí, Mục tiêu.
  - Ẩn các màn hình kê khai BHXH/thuế TNCN Việt Nam và ngày lễ mặc định riêng của Việt Nam.
- **Tóm tắt hôm nay (Today Brief) & Ngữ cảnh Vy:**
  - Ẩn các thẻ nhắc hạn thuế Việt Nam (`missing_invoice_reminder_day`, hạn nộp VAT/TNCN) đối với tổ chức Global.
  - Truyền `countryCode`, `localizationPack`, và `baseCurrency` vào ngữ cảnh hệ thống của Vy để Vy dùng đúng tiền tệ tổ chức và không viện dẫn thông tư thuế Việt Nam cho tổ chức Global.
- **Ứng dụng Di động (`apps/mobile`):** Định dạng tiền tệ theo `baseCurrency` của tổ chức thay vì cố định `VND`.
- **Giữ nguyên trải nghiệm Việt Nam:** Tổ chức Việt Nam (`localizationPack === 'vn'`) giữ nguyên 100% thanh điều hướng, tính năng và quy trình thuế/lương hiện có.

### Slice 3: Website Giới thiệu Nhận diện Tên miền (`ludy.so` và `ludy.vn`) ([#11157](https://github.com/DOS/Ludy/issues/11157))

- **Nhận diện tên miền (`apps/web/src/proxy.ts` và `apps/web/src/lib/language.ts`):** Đọc `host` / `x-forwarded-host` để xác định phiên bản (`global` hoặc `vn`):
  - Trên `ludy.so` và `www.ludy.so`: ngôn ngữ mặc định là tiếng Anh (`en`), trừ khi khách chủ động chọn `?lang=vi` (lưu trong cookie `ludy-lang`).
  - Trên `ludy.vn`, `www.ludy.vn` và localhost: giữ nguyên hành vi ưu tiên tiếng Việt / `Accept-Language` hiện tại.
- **Nội dung định vị & Nút hành động (CTA):**
  - `ludy.so` hiển thị nội dung định vị quốc tế (Hệ điều hành Doanh nghiệp AI-native cho solo founder và SME toàn cầu, Tài chính Đa tiền tệ cốt lõi, trọn bộ ứng dụng vận hành, không có tuyên bố riêng Việt Nam như TT133, Tổng cục Thuế hay "tại Việt Nam") với nút đăng nhập/bắt đầu trỏ tới `https://app.ludy.so`.
  - `ludy.vn` giữ nguyên định vị Việt Nam (TT99/TT133, hóa đơn điện tử, tuân thủ thuế Việt Nam) với nút trỏ tới `https://app.ludy.vn`.
- **Tuân thủ & Cách ly bộ nhớ đệm (Cache):**
  - Tuân thủ Chrome Web Store: `/privacy`, `/terms`, và `/support` BẮT BUỘC phục vụ trực tiếp trên cả `ludy.vn` và `ludy.so` mà không chuyển hướng (redirect).
  - Thêm `Host` (và `X-Forwarded-Host` khi cần) vào header `Vary` bất cứ khi nào nội dung phụ thuộc tên miền để CDN không trộn lẫn bộ nhớ đệm giữa `ludy.vn` và `ludy.so`.
  - URL canonical, metadata và OpenGraph khớp đúng tên miền hiện tại; giữ xanh các bài kiểm tra Lighthouse Performance và axe Accessibility trong CI.

### Slice 4: Hỗ trợ Tên miền kép `app.ludy.so` + `api.ludy.so` & Runbook Triển khai ([#11158](https://github.com/DOS/Ludy/issues/11158))

- **Bản đồ địa chỉ API phía Frontend (`apps/app/src/lib/api-base.ts`):**
  - Hỗ trợ biến tùy chọn lúc build `VITE_API_URL_ALIASES` (ví dụ `https://app.ludy.so=https://api.ludy.so`), mặc định lùi về `VITE_API_URL`.
  - Kiểm tra chặt chẽ mọi khóa và giá trị phải là origin `http(s)` thuần (không có path, query, fragment hay userinfo); báo lỗi ngay lúc tải nếu cấu hình sai.
  - Khi `window.location.origin` khớp với một mục trong `VITE_API_URL_ALIASES`, gửi lệnh gọi API tới địa chỉ API tương ứng; ngược lại dùng `VITE_API_URL`.
- **Danh sách nguồn gốc hợp lệ & chốt chặn khởi động phía Kernel (`apps/kernel/src/config.ts`, `apps/kernel/src/http.ts`, `apps/kernel/src/auth*.ts`):**
  - Bổ sung `APP_URL_ALIASES` (danh sách các origin thuần cách nhau bằng dấu phẩy; bắt buộc `https://` trên môi trường công khai).
  - Chốt chặn lúc khởi động (boot guard): trên môi trường công khai, mọi origin trong `APP_URL_ALIASES` BẮT BUỘC phải có mặt trong `CORS_ALLOWED_ORIGINS` (tương tự quy tắc hiện tại của `APP_URL`); cấu hình sai sẽ chặn khởi động ngay.
  - Chấp nhận `APP_URL` và `APP_URL_ALIASES` cho kiểm tra nguồn gốc phiên trình duyệt/CSRF, chuyển hướng sau đăng nhập OAuth, và xác thực liên kết mời/magic-link, đồng thời từ chối mọi nguồn gốc lạ.
  - Giữ nguyên `PUBLIC_URL` (`https://api.ludy.vn`) làm địa chỉ phát hành OAuth/MCP và webhook chuẩn duy nhất để không làm hỏng các webhook, token MCP và ứng dụng OAuth hiện có.
- **Runbook triển khai Production (`docs/runbooks/deploy.md`):** Ghi rõ từng bước cấu hình Cloudflare DNS, tên miền tùy chỉnh Vercel `app.ludy.so` + `VITE_API_URL_ALIASES`, ánh xạ `api.ludy.so` trên Cloud Run / Cloudflare, biến môi trường kernel (`CORS_ALLOWED_ORIGINS` + `APP_URL_ALIASES`), và cập nhật OAuth redirect URI trên DOS ID.

---

## 3. Hành vi AI (Vy) và Khả năng Chạy khi Tắt AI

- **Nhận biết ngữ cảnh:** Vy nhận `countryCode`, `localizationPack`, và `baseCurrency` từ ngữ cảnh tổ chức (triển khai ở Slice 1 và Slice 2). Với tổ chức Global, Vy hiển thị số tiền theo `baseCurrency`, tập trung vào các ứng dụng vận hành cùng Tài chính Đa tiền tệ cốt lõi và Nhân sự cốt lõi, và không trích dẫn thông tư thuế Việt Nam (TT99, TT133, CQT, BHXH) trừ khi người dùng hỏi trực tiếp.
- **Một giao diện hội thoại duy nhất:** Không tạo thêm khung chat cho các đồng nghiệp khác, không thêm nút `"Hỏi <tên>"`, không gọi đồng nghiệp vận hành (`Ly`, `Uy`, `Dy`, `My`, `Ty`) là trợ lý.
- **Khi tắt AI hoặc hết ngân sách AI:** Toàn bộ luồng Global Mode (tạo tổ chức, cài đặt, tài chính đa tiền tệ, nhân sự cốt lõi, xác thực tên miền kép, website giới thiệu) vẫn hoạt động ổn định hoàn toàn không phụ thuộc AI.

---

## 4. Bất biến Bảo mật, Cách ly Dữ liệu và Tương thích

- **Cách ly dữ liệu & RLS:** `country_code`, `localization_pack`, và `base_currency` nằm trên bảng `ludy_kernel.tenant`, được bảo vệ bởi cơ chế cách ly tổ chức, đường ghi duy nhất `Runtime.execute()` và phân quyền owner/admin trên `kernel.org.update`.
- **An toàn nguồn gốc & CSRF:** Không dùng wildcard origin, không khớp tiền tố lỏng lẻo, không chuyển hướng tới tên miền ngoài danh sách. Cả `VITE_API_URL_ALIASES` và `APP_URL_ALIASES` đều kiểm tra origin thuần và chặn sớm khi sai cấu hình.
- **Ổn định định danh phát hành:** Giữ `PUBLIC_URL` (`https://api.ludy.vn`) làm địa chỉ phát hành OAuth/MCP và webhook duy nhất đảm bảo tương thích ngược 100% cho các tích hợp đang chạy.
- **Cách ly bộ nhớ đệm:** Header `Vary: Host` (và `X-Forwarded-Host` khi cần) ngăn CDN phục vụ nhầm trang `ludy.vn` cho khách vào `ludy.so` và ngược lại.
- **Tự host mã nguồn mở:** `docker compose up` chạy độc lập không cần dịch vụ DOS; `VITE_API_URL_ALIASES` và `APP_URL_ALIASES` là tùy chọn và hoạt động an toàn khi bỏ trống.

---

## 5. Cổng Production và Trình tự Ra mắt

1. **Merge Slice 1 đến Slice 4 vào `dev`:** Mỗi slice là một PR riêng nhắm vào `dev` và phải xanh toàn bộ CI (bao gồm Migrations and hardening, Database tests, Invariant suite from base, và kiểm tra Marketing site axe/Lighthouse tương ứng).
2. **Kiểm chứng trên `beta`:** Kiểm tra đầy đủ cả luồng Việt Nam (`ludy.vn` / `app.ludy.vn`) và Global (`ludy.so` / `app.ludy.so`) trước khi đưa lên Production.
3. **Cổng duyệt Production bởi Owner (bắt buộc):** Mọi thay đổi hạ tầng Production chỉ được thực hiện sau khi Owner duyệt trực tiếp danh sách bước trong runbook tại phiên điều phối:
   - Bản ghi DNS trên Cloudflare cho `ludy.so`, `app.ludy.so`, và `api.ludy.so`.
   - Gắn tên miền tùy chỉnh trên Vercel và cấu hình biến môi trường `VITE_API_URL_ALIASES`.
   - Ánh xạ tên miền `api.ludy.so` trên Cloud Run / Cloudflare và cập nhật biến môi trường kernel (`APP_URL_ALIASES`, `CORS_ALLOWED_ORIGINS`).
   - Cập nhật danh sách OAuth redirect URI trên DOS ID.
4. **Promote `dev -> main` và gắn thẻ phát hành:** Chỉ đóng hoàn tất `#11155`, `#11156`, `#11157`, và `#11158` sau khi cả 4 slice đã được xác minh trên Production.
