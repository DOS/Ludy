# Lập kế hoạch nguồn lực & Khối lượng công việc nhóm cho Dự án (Đợt 8): Tóm tắt cho chủ sở hữu

> **Trạng thái: Đã duyệt (Accepted)** - anh JOY đã chốt cả 3 phương án đề xuất (`D-1` đến `D-3`) ngày `2026-11-29 21:13+07:00`, ghi nhận tại [bình luận #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7257182441) và [bình luận #2602](https://github.com/DOS/Ludy/issues/2602#issuecomment-7257187435). Ngày: 2026-11-29. Mốc mục tiêu: `M3 Paid pilot`, nhãn `line:projects`, `priority:P2`, issue gốc [#2602](https://github.com/DOS/Ludy/issues/2602) (`Bước 0` [#5460](https://github.com/DOS/Ludy/issues/5460), `Gói 1` [#5461](https://github.com/DOS/Ludy/issues/5461), `Gói 2` [#5462](https://github.com/DOS/Ludy/issues/5462)).
>
> Bản kế hoạch chi tiết tiếng Anh: [projects-workload.md](projects-workload.md). Tài liệu chốt kiến trúc: [ADR-0061](../adr/0061-projects-workload-and-capacity.md) (`Accepted`). Cập nhật liên kết tại [projects.md](projects.md) và [projects-v2.md](projects-v2.md).

Giải thích nhanh thuật ngữ kỹ thuật (lần đầu sử dụng):
- **RLS (`Row-Level Security` / `project_visibility`):** Khóa bảo mật ngay trong cơ sở dữ liệu PostgreSQL giúp người không thuộc dự án riêng tư (`#2604`) hoàn toàn không thấy đầu việc, số phút ước lượng hay giờ làm của dự án đó.
- **`Runtime.execute()`:** Đường ghi dữ liệu duy nhất của Ludy; mọi thao tác đổi người phụ trách, dời hạn hay cập nhật định mức đều đi qua đây để kiểm tra quyền, khóa việc AI (`ADR-0029`) và ghi nhật ký kiểm toán.
- **`shared-core`:** Phần lõi dùng chung toàn hệ thống (như hàm xóa dữ liệu tổ chức `ludy_kernel.org_purge`); mỗi khi sửa cần PO Nền tảng duyệt chéo.
- **`metered(...)` & `AI_FEATURES`:** Đồng hồ đo ngân sách AI; mọi lần gọi Vy đều đi qua đây và tắt/hết ngân sách thì tính năng lõi vẫn chạy 100%.
- **Bước 0 (`Step 0`):** Bước cập nhật bộ kiểm thử bất biến trước khi thêm bảng cơ sở dữ liệu mới, để CI không báo lỗi chéo nhánh.

---

## 1. Doanh nghiệp nhỏ (OPC / SME 3-30 người) nhận được gì và phạm vi gọn nhất

Chủ doanh nghiệp một mình (OPC) và đội ngũ SME 3-30 người thường chạy nhiều dự án cùng lúc (triển khai khách hàng, sprint sản phẩm, việc nội bộ). Hiện tại Ludy đã có Bảng việc (`Board`), Danh sách (`List`), Tiến độ (`Timeline`), Bấm giờ (`Time`) trong từng dự án và màn hình `Việc của tôi` (`My work`), nhưng chưa có một màn hình chung theo tuần để trả lời ngay:

1. **Tuần này và 2-4 tuần tới ai đang quá tải** trên tất cả các dự án được phép xem?
2. **Việc nào đang quá hạn, bị chặn (`blocked`) hoặc chưa có người nhận (`unassigned`)?**
3. **Nên chuyển việc cho ai hoặc dời hạn sang tuần nào** chỉ với 1-2 thao tác?

Đợt 8 (`#2602`, được mở lại từ `Icebox` sang `M3 Paid pilot`, `priority:P2`) bổ sung thẻ **"Khối lượng"** ngay trên đầu trang Dự án (`/o/$slug/projects`) mà không làm phức tạp thêm cho người dùng một mình.

**Ngoài phạm vi (để Icebox/bỏ qua):** ma trận phân bổ % FTE kiểu tập đoàn lớn, điều phối nguồn lực đa pháp nhân, gắn chặt vào bảng nghỉ phép/chấm công của Nhân sự (`modules/projects` chỉ giữ `dependsOn: ['kernel']`), dự báo doanh thu theo đơn giá giờ công, và tự động giao lại việc khi chưa có người bấm xác nhận.

---

## 2. Mặc định không cần cài đặt trước & Tính toán xác định (AI không tự làm toán)

1. **Không cần thiết lập ban đầu (Zero-setup):**
   - Mọi thành viên trong tổ chức (`ludy_kernel.tenant_member`) tự động hiện trong bảng khối lượng tuần mà không cần nhập định mức trước.
   - Mặc định mỗi người có **định mức `2400` phút/tuần (`40h`)** và **ngưỡng mềm `8` việc đang mở có hạn trong tuần**.
   - Nếu đội muốn tùy chỉnh riêng cho từng người, bảng mới `ludy_projects.member_capacity` cho phép đặt số phút/tuần (`60..5040`) và ngưỡng số việc (`1..50` hoặc để trống để chỉ tính theo phút).
2. **Cộng dồn 100% bằng mã xác định (zero LLM math):**
   - Trong Ludy, việc được giao theo vị trí/ghế (`assignee_position_id` trên `ludy_kernel.position`), nên hệ thống tự gom các việc thuộc mọi ghế do cùng một thành viên nắm giữ (`holder_user_id`). Việc chưa có ghế hoặc ghế đang trống đi vào nhóm **"Chưa giao" (`Unassigned`)**.
   - Tổng hợp theo khung **1 tuần, 2 tuần, 4 tuần**: số việc đang mở (`todo`, `in_progress`, `waiting`/`in_review` và việc bị chặn bởi phụ thuộc `openBlockerCount > 0`), số việc quá hạn, thời gian ước lượng tùy chọn (`ludy_projects.project_task.estimated_minutes`, mặc định để trống), phút đã ghi nhận từ `time_entry` (`#2600`), và `story_points` (`#4361`).
   - **Cảnh báo quá tải:** Ô tuần của thành viên tự bật cảnh báo quá tải khi tổng phút ước lượng vượt quá `weekly_minutes` (`2400` mặc định) HOẶC số việc mở có hạn trong tuần vượt quá `max_active_tasks` (`8` mặc định).
   - **Điều phối 1 chạm:** Bấm vào việc để đổi người phụ trách hoặc dời ngày hạn ngay tại chỗ qua `Runtime.execute()` (dùng lại lệnh chuẩn `kernel.task.update` / `tasks.update`, giữ nguyên khóa khi tác tử AI đang giữ việc `TASK_CHECKED_OUT` và gửi thông báo cho người nhận mới).

---

## 3. Bảo mật, quyền sửa định mức, Dự án riêng tư (`#2604`) và Giao diện

1. **Cách ly tuyệt đối Dự án riêng tư (`#2604`):** Truy vấn khối lượng chạy hoàn toàn trong ngữ cảnh quyền của người đang xem (`ludy_tenant`). Ai không thuộc một dự án riêng tư (`visibility = 'private'`) sẽ thấy **0 việc, 0 phút ước lượng, 0 giờ ghi nhận và 0 gợi ý** từ dự án đó trong mọi bảng tổng hợp hay danh sách ứng viên chuyển việc (được khóa bằng kiểm thử bất biến `projects-private.db.test.ts`). Bảng `ludy_projects.member_capacity` cũng gắn `apply_tenant_rls`, khóa viết tác tử `#285` (`agent_write_guard`), `briefing_sealed_closed`, và được dọn sạch trong `ludy_kernel.org_purge` (PO Nền tảng duyệt chéo `shared-core`).
2. **Phân quyền chỉnh sửa (`D-2`):**
   - Mọi thành viên (`owner`, `admin`, `member`, `viewer`) xem được khối lượng trên các dự án mình được xem.
   - `owner` và `admin` chỉnh sửa định mức tuần của bất kỳ thành viên nào; `member` tự chỉnh định mức của chính mình; `viewer` chỉ xem (`403 FORBIDDEN` nếu ghi).
3. **Giao diện & Hỗ trợ truy cập (`#2602`):**
   - Thêm tab **"Khối lượng"** ở cấp cao nhất trong `/o/$slug/projects` (`apps/app/src/routes/projects.tsx`) mà không sửa thanh điều hướng chung của Ludy.
   - Dùng bộ màu ngữ nghĩa `@ludy/ui` (không màu cứng), nút bấm tối thiểu `44 px` (`min-h-11`), hộp thoại chuyển việc điều khiển được bằng bàn phím, và phối hợp chốt câu chữ/UX cuối với nhánh Giao diện (`line:frontend`).

---

## 4. Vai trò của Vy (`gm`) và nguyên tắc chạy đủ khi tắt AI

- **Vy** (đồng nghiệp và trợ lý tổng quản của Ludy theo [DESIGN.md](../../DESIGN.md) mục 1.1; phân hệ Dự án không có đồng nghiệp riêng) hỗ trợ qua `projects.workload_rebalance_assist` (`AI_FEATURES` `'projects'`, `metered(...)`, `tools: []`):
  - Đọc số liệu khối lượng đã được mã tính sẵn và danh sách việc mở trong tầm xem (tiêu đề việc bọc khung `<<< >>>`, không đọc ghi chú riêng tư).
  - Đề xuất tối đa **3 gợi ý cân bằng việc** bằng tiếng Việt ngắn gọn (ví dụ chuyển việc A sang thành viên B hoặc dời hạn sang tuần sau), hiện rõ thẻ `"Đề xuất"` kèm hai nút **"Áp dụng"** / **"Bỏ qua"**.
  - Kiểm tra chặt chẽ ID đầu ra (`UNKNOWN_ID` chặn ngay mọi mã việc hoặc mã người không nằm trong danh sách hợp lệ người dùng đang xem) và kiểm tra số liệu (`summaryNumbersOutside`, `injection-guards`). Vy **không bao giờ** tự ý đổi người hay dời hạn.
- **Tắt AI hoặc hết ngân sách:** Toàn bộ màn hình Khối lượng, định mức, cảnh báo quá tải, đổi người, dời hạn và xuất CSV vẫn chạy đầy đủ 100%.

---

## 5. Lộ trình 3 bước & 3 quyết định đã chốt với anh JOY (`D-1` đến `D-3`)

Theo phê duyệt của anh JOY ngày `2026-11-29 21:13+07:00` ([bình luận #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7257182441), [bình luận #2602](https://github.com/DOS/Ludy/issues/2602#issuecomment-7257187435)), đội sẽ triển khai vào nhánh `dev` theo đúng thứ tự:
- **Bước 0 (`Step 0` Invariants, [#5460](https://github.com/DOS/Ludy/issues/5460)):** Chuyển trạng thái kế hoạch & `ADR-0061` sang `Accepted`, đăng ký `member_capacity` vào bộ kiểm thử bất biến (`rls-matrix`, `member-vy-background`) trước khi thêm bảng SQL ở Gói 1.
- **Gói 1 (`Slice 1`, [#5461](https://github.com/DOS/Ludy/issues/5461), `priority:P2`):** Tạo bảng `member_capacity`, thêm `project_task.estimated_minutes`, cập nhật `ludy_kernel.org_purge` (`shared-core`), kiểm thử cách ly dự án riêng tư `projects-private`, API `projects.workload.summary` & `projects.capacity.upsert`, tái sử dụng `tasks.update` cho điều phối 1 chạm, giao diện tab **"Khối lượng"** + hộp thoại điều phối (`line:frontend` soát UX/copy).
- **Gói 2 (`Slice 2`, [#5462](https://github.com/DOS/Ludy/issues/5462), `priority:P2`):** Trợ lý Vy `projects.workload_rebalance_assist` với nút `"Áp dụng"` / `"Bỏ qua"`, và xuất báo cáo tuần CSV an toàn chống lỗi công thức Excel (`=`, `+`, `-`, `@`).

| # | Quyết định | Phương án đã chốt (Ưu tiên) | Phương án thay thế | Tác động |
| --- | --- | --- | --- | --- |
| **D-1** | **Vị trí màn hình & Phạm vi:** Đặt bảng khối lượng ở đâu và giữ gọn thế nào? | **Tab `"Khối lượng"` cấp cao nhất trong `/o/$slug/projects`** (lưới `1 / 2 / 4 tuần`, nhóm chưa giao, việc quá hạn/bị chặn, điều phối 1 chạm); bỏ ngoài phạm vi ma trận % FTE, đa pháp nhân, gắn chặt Nhân sự, dự báo doanh thu, và tự giao việc không hỏi người. | **(B)** Chỉ đặt tab bên trong từng dự án (không thấy được một người bị quá tải cộng dồn qua nhiều dự án); **(C)** Nối trực tiếp bảng nghỉ phép/chấm công từ Nhân sự (tăng phụ thuộc chéo mô-đun). | Chủ doanh nghiệp và đội 3-30 người nhìn thấy ngay bức tranh tải công việc toàn đội theo tuần mà không cần cấu hình rườm rà. |
| **D-2** | **Đơn vị định mức & Quyền chỉnh sửa:** Tính tải và phân quyền sửa định mức thế nào? | **Mặc định không cần cài đặt (`2400` phút / `40h`/tuần và `8` việc mở/tuần), cho phép ghi đè tùy chọn ở `member_capacity` và `estimated_minutes` tùy chọn trên thẻ việc; `owner`/`admin` sửa cho cả đội, `member` tự sửa của mình, `viewer` chỉ xem.** | **(B)** Chỉ `owner`/`admin` được sửa định mức mọi người (tốn thao tác điều hành ở nhóm nhỏ tự chủ); **(C)** Bắt buộc nhập phút ước lượng cho mọi việc mới (phá nguyên tắc mặc định gọn nhẹ). | Dùng được ngay từ giây đầu tiên, cho phép thành viên chủ động báo công suất tuần của mình, vẫn khóa chặt `viewer` và kiểm tra quyền ở cả SQL lẫn API. |
| **D-3** | **Lộ trình gói làm & Vai trò Vy AI:** Chia gói triển khai và dùng Vy thế nào? | **Làm theo chuỗi `Bước 0` -> `Gói 1` (lưới khối lượng xác định, định mức, điều phối 1 chạm) -> `Gói 2` (Vy `projects.workload_rebalance_assist` gợi ý tối đa 3 bước kèm `"Áp dụng"` / `"Bỏ qua"` + xuất CSV an toàn); tắt AI vẫn chạy đủ 100%.** | **(B)** Chỉ làm Gói 1 (không có gợi ý cân bằng của Vy và xuất CSV); **(C)** Gộp cả AI và CSV vào Gói 1 (PR to hơn, chậm duyệt hơn). | Giao màn hình theo dõi khối lượng sớm ở Gói 1, rồi bổ sung Vy gợi ý điều phối và xuất CSV sạch lỗi bảo mật ở Gói 2. |
