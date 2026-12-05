# Projects Pro (Đợt 13): Hệ thống Mục tiêu (Goals/OKR), Trường tùy chỉnh (Custom Fields) và Tự động hóa 2 tầng thân thiện AI

> **Trạng thái: Đã chốt (Accepted)** - anh JOY đã phê duyệt phương án đề xuất (`Option A`) cho cả 3 quyết định `D-1`, `D-2`, `D-3` vào `2026-12-05 18:38+07:00` ([bình luận #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7437356627)) trong [ADR-0066](../adr/0066-projects-goals-custom-fields-automations.md).
>
> Mốc mục tiêu: `M3 Paid pilot` | Line: `line:projects` | Mức ưu tiên: `priority:P1` | Issue gốc: [#6617](https://github.com/DOS/Ludy/issues/6617) (`Bước 0` [#6618](https://github.com/DOS/Ludy/issues/6618), `Gói 1` [#6619](https://github.com/DOS/Ludy/issues/6619), `Gói 2` [#6620](https://github.com/DOS/Ludy/issues/6620), `Gói 3` [#6621](https://github.com/DOS/Ludy/issues/6621))
> Bản kế hoạch kỹ thuật tiếng Anh: [projects-pro-goals-fields-automations.md](projects-pro-goals-fields-automations.md). Kiến trúc chi tiết: [ADR-0066](../adr/0066-projects-goals-custom-fields-automations.md).

Giải thích nhanh thuật ngữ kỹ thuật (lần đầu sử dụng):
- **Mục tiêu xuyên suốt (`Goal / OKR Bridge`):** Lớp chiến lược nằm trên Dự án (`Goal -> Project -> Milestone -> Issue -> Sub-issue`), đồng bộ hai chiều qua hợp đồng chuẩn với hệ thống OKR sẵn có ở phân hệ Nhân sự (không tạo 2 nơi nhập dữ liệu trùng lặp).
- **Trường tùy chỉnh (`Custom Fields`):** Các cột dữ liệu riêng do từng dự án tự định nghĩa thêm ngoài bộ mặc định (ví dụ: Môi trường Staging/Prod, Phiên bản phát hành, Gói khách hàng, Dự toán ngân sách).
- **Tự động hóa 2 tầng (`2-Tier Automation`):** Tách rõ **Tầng 1 (Luật cố định)** chạy chắc chắn 100% và tốn 0 đồng token AI với **Tầng 2 (Đồng nghiệp AI Vy & Đề xuất)** đọc hiểu, gợi ý hoặc tạo Đề xuất chờ người duyệt.
- **Đề xuất (`Proposal`) & Khóa thao tác AI (`TASK_CHECKED_OUT`):** Mọi hành động nhạy cảm của AI đều dừng ở trạng thái chờ người bấm Duyệt 1 chạm; quy tắc tự động không bao giờ ghi đè việc mà nhân viên AI đang mở khóa xử lý.

---

## 1. Đợt 13 bổ sung 3 trụ cột nào và khác gì Linear / Plane / Jira?

### 1.1 Trụ cột 1: Hệ thống Goal (OKR) xuyên suốt, có công tắc Bật/Tắt (`D-1`)
- **Công tắc gọn nhẹ (`projects_goals_enabled`, mặc định TẮT):** Công ty nhỏ hoặc cá nhân dùng một mình không bị rối màn hình; khi cần nhìn bức tranh tổng thể theo quý chỉ cần bật 1 nút trong Cài đặt dự án.
- **Chuỗi liên kết liền mạch khi bật:**
  `Mục tiêu quý (Goal / Objective) -> Kết quả then chốt (Key Result) -> Dự án (Project) hoặc Cột mốc (Milestone) -> Đầu việc (Issue) -> Việc con (Sub-issue)`.
- **Nối thông minh với OKR Nhân sự sẵn có:** Nếu doanh nghiệp có bật phân hệ Nhân sự (HR), mỗi Mục tiêu bên Projects gắn thẳng vào `Objective / Key Result` của Công ty hoặc Phòng ban để tự cuộn tiến độ thật. Nếu tắt phân hệ HR, Mục tiêu bên Projects vẫn chạy độc lập hoàn toàn.
- **An toàn phân quyền:** Mỗi người chỉ thấy phần tiến độ cuộn từ các dự án họ có quyền đọc (`#2604`), không làm lộ dự án bí mật.

### 1.2 Trụ cột 2: Trường tùy chỉnh (Custom Fields) gọn như Plane/Linear, không nặng như Jira (`D-2`)
- **Tạo nhanh theo từng Dự án:** Tối đa **15 trường đang hoạt động/dự án** (đủ dùng cho mọi SME, tránh phình giao diện kiểu Jira).
- **8 kiểu dữ liệu chuẩn:** Văn bản ngắn, Số, **Tiền tệ** (`decimal`, tính chính xác từng đồng), Ngày, Chọn 1 (`select`), Chọn nhiều (`multi-select`), Đường link (`URL` an toàn `http/https`), Hộp kiểm (`checkbox`).
- **Dùng chung toàn bộ hệ thống:** Hiện ngay trong Chi tiết việc, tùy chọn hiện lên thẻ Kanban (`mặc định tắt` cho gọn), cột trong Danh sách, lọc & lưu được trong **Saved View**, sửa hàng loạt, dùng trong điều kiện **Automation**, và có nút riêng **`show_in_portal` (mặc định tắt)** nếu muốn cho khách hàng xem một vài trường trên Client Portal.

### 1.3 Trụ cột 3: Tự động hóa 2 tầng hiện đại và thân thiện AI (`D-3`)
Kết hợp ưu điểm **Triage Intelligence / Loops** (Linear), **Agent như đồng nghiệp & `@mention`** (Plane), và **gõ tiếng tự nhiên để tạo luật + tách luật cứng với AI** (Jira Rovo), nhưng giữ nguyên rào an toàn của Ludy:

1. **Tầng 1: Luật cố định (`Khi -> Nếu -> Thì`, tốn 0 token, chạy cả khi tắt AI)**
   - **Tối đa 25 luật/dự án**, có bộ chống lặp vòng vô tận (`depth <= 2`) và lưu nhật ký chạy rõ ràng.
   - **Sự kiện kích hoạt:** Tạo việc mới, đổi trạng thái/cột, đổi độ ưu tiên, tất cả việc con hoàn thành, GitHub PR được merge, có tín hiệu Triage mới, kết thúc Sprint/Cycle, việc quá hạn.
   - **Hành động cố định:** Đổi trạng thái/cột, đặt mức ưu tiên, gán người phụ trách, gắn nhãn, gán giá trị Custom Field, tự sinh bộ việc con từ mẫu, chuyển sang Sprint kế tiếp, báo nhắc thành viên, hoặc gửi Webhook ra ngoài.
   - **Tạo luật bằng tiếng Việt tự nhiên (`Vy`):** Chỉ cần gõ *"Khi có bug khẩn cấp chưa có người làm thì gán cho Minh và nhắc nhóm"* -> `Vy` dịch sang bản nháp luật cố định, người dùng xem lại đúng ý rồi mới bấm **Lưu**.

2. **Tầng 2: Bước đồng nghiệp AI (`@Vy`), Hàng đợi Đề xuất & Mở cho AI Coding Agent bên ngoài (MCP)**
   - **Gắn bước AI vào luật hoặc `@Vy` trong bình luận:** `Vy` tự đọc yêu cầu Triage để gợi ý nhãn/ưu tiên/việc trùng, tóm tắt chuỗi bình luận dài, gợi ý tách việc con, hoặc viết nháp bản tin phát hành cuối Sprint. Mọi kết quả AI đều gắn nhãn **`Đề xuất`** (tính phí qua đồng hồ AI, không tự ý sửa dữ liệu chính).
   - **Việc quan trọng luôn phải có người duyệt 1 chạm:** Trả lời khách hàng trên Client Portal, sửa hàng loạt hoặc dời hạn bàn giao cam kết đều tạo thành **Đề xuất chờ duyệt (`Proposal`)**.
   - **Đánh thức AI Coding Agent bên ngoài (MCP Wake an toàn):** Khi kéo việc sang cột *"Giao AI code"*, hệ thống bắn tín hiệu đánh thức qua MCP theo đúng chuẩn an toàn của Ludy (`engage-wake`): **chỉ gửi mã ID và trạng thái (không bao giờ phát tán nội dung nhạy cảm hay tên khách hàng ra ngoài kênh đánh thức)**; agent bên ngoài phải có quyền hợp lệ mới kéo chi tiết việc về làm và nộp PR.

---

## 2. Mặc định gọn cho người dùng một mình (OPC) và lộ trình chia gói

- **Mặc định zero-setup:** Không bật OKR sẵn (`false`), 0 custom field, 0 automation khi tạo dự án mới; tắt AI hoàn toàn thì Goals, Custom Fields và toàn bộ Luật cố định Tầng 1 vẫn chạy bình thường 100%.
- **Lộ trình 4 bước triển khai sau khi anh JOY đã duyệt kế hoạch:**
  1. **Bước 0 ([#6618](https://github.com/DOS/Ludy/issues/6618)):** Bổ sung kiểm thử bất biến RLS và quyền riêng tư cho 7 bảng dữ liệu mới.
  2. **Gói 1 ([#6619](https://github.com/DOS/Ludy/issues/6619), `Goals / OKR Bridge`):** Công tắc Bật/Tắt toàn tổ chức, bảng Mục tiêu & liên kết Dự án/Cột mốc, nối hợp đồng OKR Nhân sự, giao diện & kiểm thử.
  3. **Gói 2 ([#6620](https://github.com/DOS/Ludy/issues/6620), `Custom Fields`):** Định nghĩa trường tùy chỉnh & giá trị theo từng kiểu dữ liệu, tích hợp Thẻ việc/Danh sách/Saved View/Sửa hàng loạt/Client Portal.
  4. **Gói 3 ([#6621](https://github.com/DOS/Ludy/issues/6621), `Automation 2 tầng`):** Bộ máy luật cố định + nhật ký + chống lặp, trợ lý `Vy` dịch câu tiếng Việt thành luật nháp, bước `@Vy` & hàng đợi Đề xuất duyệt 1 chạm, và tín hiệu đánh thức AI Agent qua MCP.
