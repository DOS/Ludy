# 0067. Ghi chú & Việc cá nhân Pro (Wave 14A): Tự tạo từ Cuộc họp AI, Lịch xếp khung giờ và Đồng bộ Google/Apple Calendar

- Trạng thái: **Đã chấp thuận** (Chủ sở hữu JOY duyệt Phương án A cho cả `D-1`, `D-2`, `D-3` ngày `2026-12-06 08:00+07:00`, ghi nhận tại [nhật ký quyết định #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7448846623) cho [notes-meetings-calendar-wave14a.vi.md](../plan/notes-meetings-calendar-wave14a.vi.md) và Epic [#6748](https://github.com/DOS/Ludy/issues/6748)).
- Ngày: 2026-12-06
- Tham chiếu: [ADR-0067 (tiếng Anh)](0067-notes-meeting-handoff-and-calendar-timeblocking.md), [ADR-0037](0037-private-notes-and-todos.md), [ADR-0049](0049-member-scoped-vy.md), [scope.md](../product/scope.md).

## Tóm tắt 3 quyết định kiến trúc đã chốt

1. **D-1. Kết nối AI Meeting Notes -> Ghi chú & Việc cá nhân (`Option A`):**
   - Trong bước người ghi âm rà soát và chốt biên bản họp (`meetings.result.publish`), mặc định bật tuỳ chọn **Tạo Ghi chú + Việc cá nhân** (kèm nút 1 chạm ngay trên thông báo/bản tóm tắt sẵn sàng và nút **"Lưu thành việc của tôi"** trên từng đầu việc gợi ý).
   - Chạy trong ngữ cảnh người ghi âm (giữ nguyên cổng duyệt người thật của ADR-0047/0049 và RLS riêng tư của `ludy_notes.todo`).
   - Giữ nguyên quy tắc `#6108`: cuộc họp giới hạn người dự **luôn** sinh ghi chú riêng tư (`private`), chống tạo trùng khi bấm lại, lưu dấu `source_meeting_id` + `source_action_item_id` để xoá dây chuyền khi cuộc họp bị xoá hoặc xoá dữ liệu PDPL, và hoạt động đủ 100% khi tắt AI.

2. **D-2. Đồng bộ Google Calendar & Apple Calendar cho Ghi chú & Việc cá nhân (`Option A`):**
   - **Tầng 1 (Dùng ngay không cần cấu hình OAuth):**
     - Bổ sung thời lượng (`duration_minutes`, 15-480 phút) và liên kết lịch (`calendar_event_id`) cho việc cá nhân; mở màn hình **Lịch Ngày/Tuần & Xếp khung giờ (Timeblock)** ngay trong **Việc của tôi**, hiển thị giờ bận từ Google/Outlook/Apple đã kết nối + lịch họp + việc có hạn, kèm `Vy` gợi ý xếp khung trống (qua đồng hồ ngân sách AI, người dùng bấm xác nhận).
     - Bổ sung link đăng ký lịch `.ics` (`webcal://`, tự làm mới 15 phút) cho từng thành viên trên tuyến `/cal/:file` sẵn có, dùng ngay trên Apple Calendar (macOS/iOS) và Google Calendar ngay cả khi tự host không cấu hình OAuth.
   - **Tầng 2 (Đồng bộ đẩy 2 chiều tuỳ chọn):** Mở rộng kết nối Google Calendar, Microsoft 365 và Apple iCloud CalDAV sẵn có với cờ `write_back_todos` (mặc định tắt) để đẩy các việc đã xếp khung giờ ra lịch ngoài.

3. **D-3. Mặc định bảo mật tiêu đề việc cá nhân ra lịch ngoài (`Option A`):**
   - Link `.ics` mặc định chỉ hiển thị nhãn chung (`"Bận - Việc cá nhân"`) trừ khi người dùng chủ động bật hiển thị tiêu đề kèm cảnh báo chia sẻ link; tự thu hồi ngay khi huỷ liên kết hoặc rời tổ chức.
   - Ghi đẩy 2 chiều Google/Microsoft/Apple CalDAV mặc định tắt trên từng kết nối và chỉ đồng bộ khi bật opt-in.
