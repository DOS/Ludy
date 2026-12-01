# Ludy Cloud x DOS Claw: Trò chuyện với đồng nghiệp AI, tự tạo Vy và tiện ích mở rộng

> Tóm tắt tiếng Việt cho chủ sở hữu (JOY) của bản thiết kế [ludy-cloud-dos-claw.md](ludy-cloud-dos-claw.md), ngày 2026-12-01, theo [DOS/Ludy#5673](https://github.com/DOS/Ludy/issues/5673) và [DOS/DOS.AI#7053](https://github.com/DOS/DOS.AI/issues/7053). Bản tiếng Anh là tài liệu kỹ thuật chuẩn.

---

## 1. Những gì anh đã chốt (2026-12-01)

1. **Tạo tổ chức trên Ludy Cloud là có sẵn Vy ngay.** Khi một tổ chức mới được tạo trên Ludy Cloud, hệ thống tự động gọi sang DOS để tạo sẵn agent `Vy` (đồng nghiệp tổng quản và trợ lý). Người dùng không cần tự cài đặt hay ghép nối tay.
2. **Tiện ích mở rộng bán và quản lý quyền dùng tại Ludy Cloud.** Khách hàng mua thêm `Ly`, `Dy`, `Uy` (và các đồng nghiệp sau này) ngay trong Ludy Cloud. Ludy Cloud giữ danh sách quyền dùng theo từng tổ chức và gọi DOS tạo hoặc gỡ agent tương ứng; phía DOS tính phí vào ví ứng dụng của Ludy Cloud theo từng agent và lượng token sử dụng (DOS không tự áp giá bán lẻ).
3. **Thành viên trò chuyện với đồng nghiệp AI ngay trong giao diện Ludy.** Toàn bộ cuộc gọi đi từ máy chủ Ludy Cloud sang máy chủ DOS (server-to-server), trình duyệt không bao giờ gọi thẳng sang `api.dos.ai`. Phiên trò chuyện của mỗi thành viên được niêm phong riêng theo mã định danh DOS ID đã xác thực ở máy chủ.

---

## 2. Cách giữ sạch mã nguồn mở và bảo vệ bản Pilot

- **Mã nguồn mở `DOS/Ludy` giữ nguyên tính độc lập:** Chạy `docker compose up` vẫn hoạt động đầy đủ 100% mà không cần bất kỳ dịch vụ nào của DOS, không chứa đường dẫn nội bộ, khóa bí mật hay mã riêng cho DOS. Mọi bộ nối với DOS Claw nằm hoàn toàn ở lớp Cloud riêng tư (`DOS/ludy-cloud`) phía sau các cổng giao tiếp chung.
- **Không làm hỏng các tính năng AI đang chạy:** Các tính năng AI sẵn có trong app (bản tin sáng của Vy, gợi ý kế toán, CRM, nhân sự, họp, ghi chú) và các cảnh báo cố định trên Trang chủ vẫn chạy bình thường khi không có DOS Claw. Khi tắt AI, toàn bộ Ludy vẫn dùng được bình thường.
- **Ludy vẫn giữ toàn quyền kiểm soát:** Mọi thay đổi dữ liệu đều đi qua một cửa ghi duy nhất (`Runtime.execute`). Kết quả từ AI luôn được coi là dữ liệu tham khảo; các thao tác quan trọng (chi tiền, gửi tin nhắn, duyệt chứng từ) chỉ trở thành đề xuất chờ người bấm duyệt trong Ludy, không bao giờ tự chạy theo lệnh từ DOS Claw.
- **Tuyệt đối không thử nghiệm trên `pilot`:** Môi trường `pilot` đang chạy thật sẽ không bao giờ bị dùng để kiểm thử. Việc kiểm thử tích hợp hai chiều sẽ chạy trên một cụm Ludy Beta tự cài riêng biệt đặt trên hạ tầng DOS Beta với tổ chức giả lập. Mọi kết nối tới `pilot` sau này đều phải có anh duyệt riêng và có quy trình vận hành (runbook) đi kèm.

---

## 3. Kế hoạch triển khai 5 bước gọn

1. **Bước A (Lõi mở `DOS/Ludy`):** Thêm hai cổng giao tiếp chung cho trò chuyện và cấp phát agent (mặc định không làm gì khi tự cài), bảng lưu quyền đồng nghiệp của tổ chức, bảng lưu hội thoại riêng theo từng thành viên, và nối vào đồng hồ đo ngân sách AI.
2. **Bước B (Máy chủ `apps/kernel`):** Đọc mã định danh DOS ID đã xác thực từ phiên đăng nhập ở máy chủ (không tin dữ liệu trình duyệt tự khai), kiểm tra công tắc dừng AI, ngân sách và phân quyền, rồi chuyển tiếp luồng trả lời trực tiếp (SSE) về giao diện.
3. **Bước C (Giao diện `apps/app`):** Xây ngăn trò chuyện với Vy và các đồng nghiệp AI đang bật trong app, hiển thị rõ thẻ đề xuất dẫn về hàng đợi duyệt của Ludy, nút bấm tối thiểu 44px cho điện thoại, chạy mượt cả khi tắt AI hoặc hết ngân sách.
4. **Bước D (Kho riêng `DOS/ludy-cloud`):** Cài đặt bộ nối riêng nói chuyện với DOS Gateway bằng khóa xác thực `private_key_jwt` (ES256), gọi API tạo/gỡ agent cho Vy và các gói mở rộng, đồng thời nối đối soát ví thanh toán với DOS.
5. **Bước E (Nghiệm thu trên Beta):** Chạy bộ kiểm thử đầu cuối trên cụm Ludy Beta và DOS Beta: tự tạo Vy khi lập tổ chức, mua/hủy thêm Ly/Dy/Uy, hai thành viên A và B cùng hỏi đáp mà không lộ lịch sử hay trí nhớ chéo, khóa chặt khi thu hồi quyền/tắt AI/hết tiền/giả mạo chữ ký webhook, và thử trọn vòng đề xuất qua MCP tới lúc người bấm duyệt trong Ludy.

---

## 4. Hai quyết định cần anh duyệt trước khi làm Bước D và Bước E

1. **Tạo kho mã nguồn riêng `DOS/ludy-cloud` (hiện chưa có trong tổ chức `DOS/` trên GitHub) và đăng ký thông tin ứng dụng Ludy Cloud Beta phía DOS:** để đội ngũ có chỗ đặt bộ nối riêng tư (khóa `private_key_jwt`, thanh toán ví ứng dụng) mà không đưa bất kỳ thứ gì riêng của DOS vào kho mở `DOS/Ludy`.
2. **Đồng ý dựng cụm kiểm thử Ludy Beta tự cài riêng trên hạ tầng DOS Beta:** chạy `docker compose` với `OAUTH_SERVER=on` và đăng nhập DOS Beta ID, dùng tổ chức giả lập để nghiệm thu Bước E, giữ nguyên an toàn tuyệt đối cho môi trường `pilot`.
