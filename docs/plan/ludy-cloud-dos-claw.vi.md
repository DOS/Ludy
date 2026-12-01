<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Ludy Cloud x DOS Claw: Trò chuyện với đồng nghiệp AI, tự tạo Vy và tiện ích mở rộng

> Tóm tắt tiếng Việt cho chủ sở hữu (JOY) của bản thiết kế [ludy-cloud-dos-claw.md](ludy-cloud-dos-claw.md), cập nhật ngày 2026-12-01 (đã chốt A1, A2, A3), theo [DOS/Ludy#5673](https://github.com/DOS/Ludy/issues/5673) ([Slice A #5681](https://github.com/DOS/Ludy/issues/5681), [Slice B #5682](https://github.com/DOS/Ludy/issues/5682), [Slice C #5683](https://github.com/DOS/Ludy/issues/5683)) và [DOS/DOS.AI#7053](https://github.com/DOS/DOS.AI/issues/7053) / [DOS/DOS.AI#8853](https://github.com/DOS/DOS.AI/pull/8853). Bản tiếng Anh là tài liệu kỹ thuật chuẩn.

---

## 1. Những gì anh đã chốt (2026-12-01)

1. **Tạo tổ chức trên Ludy Cloud là có sẵn Vy ngay.** Khi một tổ chức mới được tạo trên Ludy Cloud, hệ thống tự động gọi cổng cấp phát cấu hình qua `.env` để tạo sẵn agent `Vy` (đồng nghiệp tổng quản và trợ lý). Người dùng không cần tự cài đặt hay ghép nối tay.
2. **Tiện ích mở rộng bán và quản lý quyền dùng tại Ludy Cloud.** Khách hàng mua thêm `Ly`, `Dy`, `Uy` (và các đồng nghiệp sau này) ngay trong Ludy Cloud. Ludy giữ danh sách quyền dùng theo từng tổ chức và gọi API tạo hoặc gỡ agent tương ứng; phía DOS tính phí vào ví ứng dụng của Ludy Cloud theo từng agent và lượng token sử dụng (DOS không tự áp giá bán lẻ).
3. **Thành viên trò chuyện với đồng nghiệp AI ngay trong giao diện Ludy.** Toàn bộ cuộc gọi đi từ máy chủ Ludy (`apps/kernel`) sang cổng giao tiếp agent ngoài (`AGENT_GATEWAY_URL`, server-to-server), trình duyệt không bao giờ gọi thẳng sang `api.dos.ai`. Phiên trò chuyện của mỗi thành viên được niêm phong riêng theo mã định danh DOS ID đã xác thực ở máy chủ.

### Ba quyết định bổ sung anh đã chốt (A1, A2, A3)

- **A1 (Đặt bộ kết nối HTTP+SSE chuẩn RFC 7523 ngay trong lõi mở `DOS/Ludy`):** Bộ kết nối HTTP+SSE dùng khóa ES256 (`private_key_jwt` theo RFC 7523) nằm trực tiếp trong lõi mở `DOS/Ludy` (`packages/agent`, `apps/kernel`, `apps/app`), điều khiển qua `.env` (`AGENT_GATEWAY_URL`, `AGENT_GATEWAY_CLIENT_ID`, `AGENT_GATEWAY_KEY_ID`, `AGENT_GATEWAY_PRIVATE_KEY_PEM` / `AGENT_GATEWAY_PRIVATE_KEY_FILE`) và **tắt 100% theo mặc định** khi chưa đặt `AGENT_GATEWAY_URL`. Kho mở không chứa bất kỳ đường dẫn hay khóa bí mật nào của DOS, `docker compose up` vẫn tự chạy độc lập hoàn toàn, và **không cần lập kho mã nguồn riêng `DOS/ludy-cloud` cho phần trò chuyện**. Chỉ khóa bí mật triển khai và phần thu tiền/thanh toán bán lẻ Cloud sau này mới nằm ngoài lõi mở.
- **A2 (Duyệt dựng cụm Ludy Beta tự cài riêng):** Anh đã đồng ý triển khai cụm Ludy Beta tự cài riêng trên hạ tầng DOS Beta (`docker compose`, `OAUTH_SERVER=on`, `AUTH_SIGN_IN=oauth`, `AGENT_GATEWAY_*`, tổ chức giả lập) theo quy trình [ludy-beta-dos-claw-stack.md](../runbooks/ludy-beta-dos-claw-stack.md), giữ nguyên an toàn tuyệt đối cho môi trường `pilot`.
- **A3 (Đã mở 3 đầu việc theo dõi trong `DOS/Ludy`):** Slice A ([#5681](https://github.com/DOS/Ludy/issues/5681)), Slice B ([#5682](https://github.com/DOS/Ludy/issues/5682)) và Slice C ([#5683](https://github.com/DOS/Ludy/issues/5683)), đồng bộ đúng hợp đồng API đã hợp nhất ở `DOS/DOS.AI#8853` (`POST /v1/apps/oauth/token`, `POST /v1/apps/agents/{agent_id}/sessions`, luồng SSE `POST .../messages`, `GET .../events`, `POST .../interrupt`; ưu tiên API trước, SDK sau).

---

## 2. Cách giữ sạch mã nguồn mở và bảo vệ bản Pilot

- **Mã nguồn mở `DOS/Ludy` giữ nguyên tính độc lập:** Chạy `docker compose up` khi không cấu hình `AGENT_GATEWAY_URL` sẽ tắt hoàn toàn kết nối agent ngoài, hoạt động đầy đủ 100% mà không cần bất kỳ dịch vụ nào của DOS, không chứa đường dẫn nội bộ, khóa bí mật hay mã riêng cho DOS.
- **Không làm hỏng các tính năng AI đang chạy:** Các tính năng AI sẵn có trong app (bản tin sáng của Vy, gợi ý kế toán, CRM, nhân sự, họp, ghi chú) và các cảnh báo cố định trên Trang chủ vẫn chạy bình thường khi không có DOS Claw. Khi tắt AI, toàn bộ Ludy vẫn dùng được bình thường.
- **Ludy vẫn giữ toàn quyền kiểm soát:** Mọi thay đổi dữ liệu đều đi qua một cửa ghi duy nhất (`Runtime.execute`). Kết quả từ AI luôn được coi là dữ liệu tham khảo; các thao tác quan trọng (chi tiền, gửi tin nhắn, duyệt chứng từ) chỉ trở thành đề xuất chờ người bấm duyệt trong Ludy, không bao giờ tự chạy theo lệnh từ DOS Claw.
- **Tuyệt đối không thử nghiệm trên `pilot`:** Môi trường `pilot` đang chạy thật sẽ không bao giờ bị dùng để kiểm thử. Việc kiểm thử tích hợp hai chiều chạy trên cụm Ludy Beta tự cài riêng biệt đặt trên hạ tầng DOS Beta với tổ chức giả lập theo [ludy-beta-dos-claw-stack.md](../runbooks/ludy-beta-dos-claw-stack.md).

---

## 3. Lộ trình triển khai 5 bước (đã mở issue và chốt quy trình Beta)

1. **Bước A ([#5681](https://github.com/DOS/Ludy/issues/5681), lõi mở `DOS/Ludy`):** Thêm cổng giao tiếp chung cho trò chuyện và cấp phát agent cùng bộ kết nối RFC 7523 ES256 HTTP+SSE bám đúng hợp đồng `DOS/DOS.AI#8853` (mặc định tắt 100% khi trống `AGENT_GATEWAY_URL`), bảng lưu quyền đồng nghiệp của tổ chức, bảng lưu hội thoại riêng theo từng thành viên, và nối vào đồng hồ đo ngân sách AI.
2. **Bước B ([#5682](https://github.com/DOS/Ludy/issues/5682), máy chủ `apps/kernel`):** Đọc mã định danh DOS ID đã xác thực từ phiên đăng nhập ở máy chủ (không tin dữ liệu trình duyệt tự khai), kiểm tra công tắc dừng AI, ngân sách và phân quyền, rồi chuyển tiếp luồng trả lời trực tiếp (SSE) về giao diện.
3. **Bước C ([#5683](https://github.com/DOS/Ludy/issues/5683), giao diện `apps/app`):** Xây ngăn trò chuyện với Vy và các đồng nghiệp AI đang bật trong app, hiển thị rõ thẻ đề xuất dẫn về hàng đợi duyệt của Ludy, nút bấm tối thiểu 44px cho điện thoại, chạy mượt cả khi tắt AI hoặc hết ngân sách.
4. **Bước D (Khóa triển khai & thanh toán bán lẻ Cloud sau này):** Không cần kho mã riêng cho trò chuyện (theo A1); chỉ giữ các khóa bí mật môi trường (`AGENT_GATEWAY_*`) trong kho lưu khóa của từng môi trường và phần thu tiền/thanh toán bán lẻ cho các gói `Ly`, `Dy`, `Uy` ở ngoài lõi mở khi mở bán thương mại.
5. **Bước E (Nghiệm thu trên Beta, đã duyệt theo A2):** Khi DOS Beta mở kết nối trong 2 đến 3 ngày tới, chạy đúng 5 bài kiểm thử nghiệm thu trong [ludy-beta-dos-claw-stack.md](../runbooks/ludy-beta-dos-claw-stack.md): tự tạo Vy khi lập tổ chức giả lập, bật/tắt thêm Ly/Dy/Uy, hai thành viên A và B cùng hỏi đáp không lộ lịch sử hay trí nhớ chéo, khóa chặt khi thu hồi quyền/tắt AI/hết ngân sách/giả mạo chữ ký webhook, và thử trọn vòng đề xuất qua MCP tới lúc người bấm duyệt trong Ludy.
