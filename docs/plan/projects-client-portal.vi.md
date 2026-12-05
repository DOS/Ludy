# Cổng thông tin khách hàng cho Dự án (`#2603`): Tóm tắt cho chủ sở hữu

> **Trạng thái: Đã chốt (Accepted)** - anh JOY đã phê duyệt phương án đề xuất (`Option A`) cho cả 4 quyết định `D-1` đến `D-4` vào `2026-12-02 15:11+07:00` ([bình luận #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7339157337), [bình luận #2603](https://github.com/DOS/Ludy/issues/2603#issuecomment-7339157452)). Ngày: 2026-12-02. Mốc mục tiêu: `M3 Paid pilot`, nhãn `line:projects`, `priority:P2`, issue gốc [#2603](https://github.com/DOS/Ludy/issues/2603) (`Bước 0` [#5892](https://github.com/DOS/Ludy/issues/5892), `Gói 1` [#5893](https://github.com/DOS/Ludy/issues/5893), `Gói 2` [#5894](https://github.com/DOS/Ludy/issues/5894)).
>
> Bản kế hoạch chi tiết tiếng Anh: [projects-client-portal.md](projects-client-portal.md). Tài liệu chốt kiến trúc: [ADR-0062](../adr/0062-projects-client-portal-links.md) (`Accepted`). Tham chiếu liên quan: [projects.md](projects.md), [projects-v2.md](projects-v2.md), [projects-public-roadmap.md](projects-public-roadmap.md).

Giải thích nhanh thuật ngữ kỹ thuật (lần đầu sử dụng):
- **Liên kết năng lực (`Capability link` / `token_hash`):** Đường dẫn ngẫu nhiên 256-bit rất khó đoán; hệ thống chỉ lưu mã băm SHA-256 (`token_hash`) trong cơ sở dữ liệu (không lưu mã gốc), hết hạn mặc định sau 30 ngày và có thể thu hồi hoặc đổi mã mới ngay lập tức.
- **Danh sách việc chọn tay (`portal_task` allowlist):** Khách hàng chỉ thấy đúng những đầu việc mà thành viên dự án chủ động tích chọn đưa ra cổng; mọi việc còn lại, bình luận nội bộ, ghi chú riêng, người phụ trách, định mức giờ hay đơn giá giờ công đều bị ẩn hoàn toàn.
- **Dữ liệu không tin cậy (`tainted = true`):** Mọi nội dung do khách hàng gửi từ ngoài vào (tên, nhận xét, yêu cầu chỉnh sửa) đều bị gắn nhãn `tainted` theo `ADR-0018`, không bao giờ tự động đổi trạng thái công việc nội bộ và được bọc rào khi đưa cho Vy tóm tắt.
- **OTP 6 số qua email (`portal_otp`, không CAPTCHA `#203`):** Tùy chọn khóa thêm một lớp mã xác thực 6 số gửi qua email cho tối đa 10 địa chỉ email khách hàng được phép xem, dùng cookie phiên ký HMAC (`HttpOnly`), không cần mật khẩu và không phụ thuộc dịch vụ CAPTCHA bên ngoài.
- **`shared-core` & Bước 0 (`Step 0`):** Phần lõi dùng chung toàn hệ thống (như `http.ts`, `ludy_kernel.org_purge`, danh sách đường dẫn công khai `route-coverage.test.ts`); mọi sửa đổi ở đây cần PO Nền tảng duyệt chéo, và Bước 0 đăng ký trước bảng/đường dẫn vào bộ kiểm thử bất biến trước khi chạy migration.

---

## 1. Mục tiêu cho doanh nghiệp nhỏ (OPC / SME) & khác biệt với Lộ trình công khai (`#4397`)

Các agency, văn phòng kế toán/luật, đội dịch vụ nhỏ (3-30 người) và người làm tự do (OPC) dùng Ludy Dự án thường xuyên phải trả lời khách hàng trên Zalo hoặc email xem đầu việc đã làm tới đâu, cần duyệt phần nào. Mở toàn bộ không gian làm việc cho khách lại rò rỉ bình luận nội bộ, đơn giá giờ công, khối lượng nhân viên hoặc các dự án khác.

**Cổng khách hàng (`#2603`) tách biệt hoàn toàn với Lộ trình công khai (`#4397`):**
- **Lộ trình công khai (`/-/roadmap/:orgSlug/:boardSlug`, `ADR-0057`):** Bảng công khai thu thập ý tưởng và bình chọn của nhiều người dùng sản phẩm; **cấm** nối với dự án riêng tư (`#2604`).
- **Cổng khách hàng (`/-/portal/:token`, `ADR-0062`):** Trang riêng của từng dự án gửi cho đúng khách hàng của dự án đó qua mã liên kết bảo mật (kèm tùy chọn khóa email OTP), hỗ trợ cả dự án thường và dự án riêng tư (`#2604`) khi thành viên được quyền chủ động chia sẻ.

**Ngoài phạm vi (không làm để giữ gọn cho SME):** không tạo tài khoản/mật khẩu cho khách hàng, không tính phí ghế khách mời (`guest seat`), không làm bảng điều khiển đa tổ chức kiểu agency lớn, không gắn tên miền riêng (`CNAME`) hay đăng nhập SSO/SAML, và không cho khách tự tạo việc hay tự đổi trạng thái việc trong `ludy_kernel.task`.

---

## 2. Hàng rào bảo mật, quyền riêng tư và dữ liệu được hiển thị

1. **Mã liên kết băm SHA-256 & kiểm soát cổng công khai (`ADR-0053`):**
   - Khi tạo hoặc đổi mới liên kết (`projects.portal.link.create` / `rotate`), đường dẫn `/-/portal/:token` chỉ hiện đúng **1 lần** để sao chép; máy chủ chỉ lưu `token_hash`.
   - Mặc định hết hạn sau **30 ngày** (`1..365` ngày), có nút thu hồi ngay (`revoked_at`).
   - Mọi yêu cầu công khai đi qua `publicPageAllowed` (`ludy_projects.public_page_org` + kiểm tra gói cước `projects`), trả về cùng một mã `404` đồng nhất nếu mã sai, hết hạn, bị thu hồi, người tạo đã rời tổ chức, hoặc mô-đun Dự án đang tắt. Giới hạn tần suất `60` lượt xem/phút và `10` lần gửi OTP/phản hồi mỗi phút.
2. **Tùy chọn khóa thêm OTP 6 số theo danh sách email (`allowed_emails`, tối đa 10 email):**
   - Mặc định để trống (ai có liên kết bí mật đều xem được). Nếu dự án nhạy cảm, chủ dự án nhập danh sách email khách hàng; khách phải nhập email và mã OTP 6 số (không dùng CAPTCHA theo `#203`) để nhận cookie `HttpOnly` ký HMAC.
   - Bảng `ludy_projects.portal_otp` là bảng `MACHINERY` (không cấp quyền đọc/ghi cho vai trò đăng nhập thông thường, dọn dẹp hàng đêm). Khi yêu cầu OTP, hệ thống trả về thông báo đồng nhất để người lạ không dò được email nào có trong danh sách.
3. **Chỉ hiển thị đầu việc đã chọn (`portal_task`) & bảo vệ Dự án riêng tư (`#2604`):**
   - Thành viên có quyền xem dự án (vượt qua kiểm tra `#2604` `project_visibility` và phạm vi pháp nhân `le_scope`) mới được chọn từng việc vào `portal_task`, có thể đặt `client_title` (tên hiển thị cho khách) và `client_summary` (mô tả gọn) thay cho tiêu đề nội bộ. Việc được tạo từ một cuộc họp (`source_ref` có kiểu bắt đầu bằng `meetings.`) bắt buộc phải có `client_title`: trang công khai chỉ hiện việc đó dưới tên này và không hiện nếu thiếu, để tiêu đề của cuộc họp không bao giờ đến tay khách (#6107). Khi lưu một dự án thành mẫu, các việc loại này (kể cả việc lặp có `via` và việc từ mục lộ trình có tín hiệu cuộc họp, #6163) không được chép vào mẫu, vì mẫu dự án dùng chung toàn tổ chức (`projects.template.list`) và việc tạo từ mẫu sẽ không còn dấu nguồn gốc. Quy tắc này cũng áp dụng cho các lần lặp của một chuỗi việc lặp tạo trước #6121 (một lần chạy bù khi di trú đánh dấu nguồn của chúng), cho việc tạo từ một mục lộ trình có tín hiệu từ cuộc họp (#6123, đóng dấu `via` ngay khi tạo trong #6173), và cho các mẫu tùy chỉnh lưu trước #6121 đã được dọn sạch trong di trú `20270429130000_ludy_projects_template_meeting_title_cleanup.sql` (#6163: bỏ các bước có tiêu đề khớp việc từ cuộc họp ở dự án gốc khỏi `template_tasks`, không thêm dấu nguồn vào `template_tasks`, và đóng dấu `via` lên các việc đã tạo sẵn trước đó từ các mẫu này). Giới hạn được chấp nhận, chờ PO Dự án xác nhận: lần lặp mà bản trước đã bị xóa (hoặc một vòng lặp tự trỏ lẫn nhau) thì không truy được nguồn; việc dọn mẫu trước #6121 đối chiếu qua nhật ký `projects.template.create` (`sourceProjectId`) và các việc còn trong dự án gốc, nên nếu thiếu nhật ký, dự án gốc hoặc việc gốc đã bị xóa trước khi dọn, hoặc bước mẫu được nhập thủ công (`tasks: [...]`), hệ thống không truy được nguồn; văn bản từ cuộc họp do người dùng tự chép vào việc thì không có dấu nguồn, vì vậy biểu mẫu thêm và sửa việc hiện đúng tiêu đề khách sẽ thấy trước khi chia sẻ.
   - Hàm `SECURITY DEFINER` đọc cổng khách hàng **không bao giờ** trả về: bình luận nội bộ (`task_comment`), mô tả gốc nội bộ, người/ghế phụ trách, bảng định mức (`member_capacity`), giờ công/đơn giá (`time_entry`), ghi chú riêng (`ludy_notes.note`), hay các việc không nằm trong `portal_task`.
   - Mọi bảng mới (`portal_link`, `portal_task`, `portal_feedback`, `portal_update`) đều gắn `apply_tenant_rls`, khóa viết tác tử `#285`, `briefing_sealed_closed`, `project_visibility` (`#2604`), xuất/xóa dữ liệu PDPL (`offboarding.ts` bỏ `token_hash` và `submitter_email_hash`), và `ludy_kernel.org_purge` (`shared-core`).
4. **Phản hồi nghiệm thu từ khách (`portal_feedback`, Gói 2) & Bản tin tiến độ (`portal_update`):**
   - Tắt mặc định (`allow_client_feedback = false`). Khi bật, khách có thể gửi nhận xét hoặc bấm **Duyệt (`approved`) / Yêu cầu sửa (`changes_requested`)** trên sản phẩm bàn giao (`<= 2000` ký tự, gắn cờ `tainted = true`). Đội ngũ xem và trả lời ngay trong tab **"Cổng khách hàng"**; phản hồi của khách **không bao giờ** tự đổi trạng thái `ludy_kernel.task.status`.

---

## 3. Vai trò của Vy (`projects.portal_status_draft`) & nguyên tắc tắt AI vẫn chạy 100%

- **Vy** (`gm`, đồng nghiệp và trợ lý chung theo [DESIGN.md](../../DESIGN.md) mục 1.1) hỗ trợ viết nháp bản tin cập nhật tiến độ cho khách (`AI_FEATURES['projects.portal_status_draft'] = 'projects'`, qua `metered(...)`, `tools: []`):
  - Chỉ đọc danh sách việc đã đưa vào `portal_task` và các phản hồi `portal_feedback` đã bọc khung bảo vệ `<<< >>>` (không đọc bình luận nội bộ, ghi chú riêng hay giá giờ công).
  - Kiểm tra chặt chẽ bằng `summaryNumbersOutside`, `draftLinksOutside` và bộ lọc chống tiêm lệnh (`injection-guards.ts`).
  - Bản nháp của Vy chỉ ở trạng thái nháp (`draft`); **bắt buộc** thành viên xem lại và bấm nút **"Đăng cập nhật"** (`projects.portal.publish_update`) thì khách hàng mới nhìn thấy.
- **Khi tắt AI hoặc hết ngân sách:** Toàn bộ việc tạo/đổi/thu hồi liên kết, chọn việc đưa ra cổng, khóa OTP email, nhận phản hồi khách hàng, trả lời phản hồi và tự viết/đăng bản tin tiến độ vẫn hoạt động 100%.

---

## 4. Lộ trình 3 bước & 4 quyết định đã chốt với anh JOY (`D-1` đến `D-4`)

Theo phê duyệt của anh JOY vào `2026-12-02 15:11+07:00` ([bình luận #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7339157337), [bình luận #2603](https://github.com/DOS/Ludy/issues/2603#issuecomment-7339157452)), cả 4 quyết định đều chốt theo **Phương án A** và triển khai lần lượt vào nhánh `dev`:
- **Bước 0 (`Step 0` Invariants, [#5892](https://github.com/DOS/Ludy/issues/5892)):** Chuyển kế hoạch & `ADR-0062` sang `Accepted`; đăng ký 5 bảng mới (trong đó `portal_otp` thuộc `MACHINERY`) vào `rls-matrix.db.test.ts`, `member-vy-background.db.test.ts` và 4 đường dẫn `/api/projects/portal/*` vào `route-coverage.test.ts` (`PENDING`, cần PO Nền tảng duyệt `shared-core`) + `app-gate-routes.test.ts`.
- **Gói 1 (`Slice 1`, [#5893](https://github.com/DOS/Ludy/issues/5893) - Cổng chỉ đọc):** Tạo bảng `portal_link` và `portal_task`, cập nhật `ludy_kernel.org_purge` (`shared-core`), mở API `POST /api/projects/portal/view` trong `http.ts` (`shared-core`) qua `publicPageAllowed`, thêm kiểm thử cách ly `#2604` (`projects-private.db.test.ts`), giao diện trang khách `/-/portal/:token` và tab nội bộ **"Cổng khách hàng"** (phối hợp UX/câu chữ với `line:frontend`).
- **Gói 2 (`Slice 2`, [#5894](https://github.com/DOS/Ludy/issues/5894) - OTP tùy chọn, Phản hồi khách hàng & Vy viết nháp cập nhật):** Tạo `portal_otp` (`MACHINERY`), `portal_feedback` (`tainted = true`), `portal_update`; cập nhật `org_purge` và `http.ts` (`shared-core`); bật khóa OTP 6 số cho `allowed_emails`, thanh duyệt/góp ý của khách + trả lời nội bộ, và nút nhờ Vy viết nháp cập nhật (`projects.portal_status_draft`).

| # | Quyết định | Phương án đã chốt (A - Khuyên dùng) | Phương án thay thế | Tác động |
| --- | --- | --- | --- | --- |
| **D-1** | **Cách xác thực & chia sẻ cổng:** Khách hàng mở cổng bằng gì? | **Liên kết năng lực 256-bit (lưu mã băm `token_hash`, mặc định hết hạn 30 ngày, thu hồi/đổi mã 1 chạm) + tùy chọn khóa thêm OTP 6 số theo danh sách `allowed_emails` (`1..10` email, không CAPTCHA, cookie `HttpOnly`)** | **(B)** Bắt buộc tạo tài khoản/mật khẩu khách riêng; **(C)** Liên kết mở vĩnh viễn không hết hạn và không có lớp OTP tùy chọn | Khách xem nhanh chỉ với 1 liên kết, nhưng dự án nhạy cảm vẫn khóa thêm được bằng email OTP và thu hồi tức thì, không phát sinh tài khoản khách hay CAPTCHA. |
| **D-2** | **Phạm vi dữ liệu hiển thị:** Khách thấy những đầu việc nào? | **Chỉ hiển thị đầu việc được tích chọn vào `portal_task` + tùy chọn đổi tên/mô tả thân thiện (`client_title`, `client_summary`) + tùy chọn ẩn/hiện hạn chót (`show_due_date`); ẩn tuyệt đối bình luận nội bộ, người làm, công suất, giờ công/đơn giá và ghi chú riêng** | **(B)** Tự động chia sẻ toàn bộ mọi việc trong dự án (rất dễ lộ tên việc nội bộ); **(C)** Tạo bản sao tách rời (mất đồng bộ trạng thái tự động) | Ngăn rò rỉ dữ liệu nội bộ trên cả dự án thường và dự án riêng tư `#2604` nhưng vẫn đồng bộ trạng thái tự động. |
| **D-3** | **Tương tác của khách hàng:** Khách được thao tác gì trên cổng? | **Mặc định chỉ xem (`allow_client_feedback = false`); cho phép bật tùy chọn gửi nhận xét / duyệt bàn giao (`approved` / `changes_requested` / `comment`, gắn `tainted = true`, `<= 2000` ký tự), đội ngũ trả lời từ bên trong Ludy, không bao giờ tự đổi trạng thái việc nội bộ** | **(B)** Chỉ xem hoàn toàn vĩnh viễn (khách lại phải quay ra Zalo nhắn duyệt); **(C)** Cho khách tự tạo việc hoặc kéo đổi trạng thái việc trực tiếp (vi phạm quy tắc dữ liệu không tin cậy) | Cho phép nghiệm thu gọn ngay trên cổng mà không để dữ liệu ngoài làm hỏng quy trình hay khóa việc của tác tử AI. |
| **D-4** | **Lộ trình gói làm & Vai trò của Vy:** Chia gói và dùng Vy như thế nào? | **`Bước 0` bất biến -> `Gói 1` (cổng chỉ đọc + chọn đầu việc) -> `Gói 2` (tùy chọn OTP + phản hồi khách hàng + bản tin tiến độ với Vy `projects.portal_status_draft` chờ người bấm đăng); tắt AI vẫn chạy 100%** | **(B)** Chỉ làm cổng thủ công không có Vy hỗ trợ viết nháp bản tin; **(C)** Gộp hết vào một PR lớn (chậm kiểm tra và duyệt bảo mật) | Giao sớm đường dẫn chia sẻ tiến độ sạch gọn ở Gói 1, rồi bổ sung OTP, phản hồi nghiệm thu và trợ lý Vy ở Gói 2. |
