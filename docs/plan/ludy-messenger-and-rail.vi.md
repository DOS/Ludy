# Ludy Messenger và App Rail: Bản Đặc tả Thiết kế

> **Trạng thái: Đã duyệt (Quyết định của Owner ngày 2026-12-16; cập nhật 2026-12-28 cho `@mention` thống nhất trong Messenger, #13378).** Ngày: 2026-12-16. Issue: #9274. Nhóm: `line:platform`, `priority:P1`.
>
> Xây dựng dựa trên [DESIGN.md](../../DESIGN.md) (Mục 1.1 về chính sách đồng nghiệp AI, `@mention` thống nhất trong Chat & kiến trúc điều hướng), [scope.md](../product/scope.md) (Tiêu chí AI-first cho OPC/SME), và ADR-0055 (Desktop Client). Bản tiếng Anh: [ludy-messenger-and-rail.md](ludy-messenger-and-rail.md).

---

## 1. Mục tiêu, Sự phù hợp với OPC/SME và Các giới hạn

### 1.1 Mục tiêu Sản phẩm
Hợp nhất trải nghiệm Ludy thành một không gian làm việc hàng ngày thống nhất theo phong cách Lark, được trang bị lõi AI-Native. Chúng ta sẽ thay thế menu chuyển đổi ứng dụng cũ bằng thanh App Rail dọc cố định để chuyển đổi nhanh với 1 click, ra mắt Ludy Messenger để tích hợp sâu vào quy trình kinh doanh, thiết lập Không gian làm việc Vy luôn bật, và đóng gói tất cả trong một ứng dụng Desktop mang cảm giác native (`apps/desktop`).

### 1.2 Tiêu chí AI-First cho OPC/SME

| Tiêu chí | Yêu cầu | Cách thiết kế đáp ứng |
| --- | --- | --- |
| **1. Phù hợp** | Phục vụ công việc OPC/SME làm ít nhất mỗi tháng | Hợp nhất giao tiếp, duyệt đơn và chuyển đổi bối cảnh hàng ngày cho nhóm nhỏ. |
| **2. Cốt lõi** | Một người có thể dùng với thiết lập mặc định | Tổ chức 1 người chỉ thấy Vy và luồng duyệt đơn, không rườm rà; Messenger tự mở rộng khi có thêm người. |
| **3. Có phần AI** | Hành động của AI rõ ràng | Vy là kênh đồng nghiệp AI cấp cao nhất luôn túc trực; trong Messenger người dùng còn có thể `@mention` trực tiếp đồng nghiệp AI đã thuê (`@Ly`, `@Uy`, `@Dy`) trong luồng trả lời. |
| **4. Người duyệt** | Người duyệt chi tiền, tin nhắn | Thẻ duyệt đơn 1-click giữ nguyên luồng duyệt của con người qua `Runtime.execute()`. |
| **5. Bảo mật** | Độc lập dữ liệu, chạy được `docker compose up` | Desktop app tải trực tiếp Web SPA; dữ liệu realtime qua SSE/WebSocket/Postgres LISTEN với `org_id` + RLS nghiêm ngặt. |

### 1.3 Các giới hạn (Non-Goals)
- **Không nhồi nhét trợ lý (bolted-on assistant):** KHÔNG BAO GIỜ mở Vy hoặc không gian làm việc mặc định ra một màn hình trống rỗng kiểu "Tôi có thể giúp gì cho bạn hôm nay?" với các gợi ý chung chung. KHÔNG BAO GIỜ nhồi nhét các menu AI riêng biệt tách rời khỏi các ứng dụng kinh doanh thực tế.
- **Không làm tính năng Doanh nghiệp lớn:** Không làm phân quyền ma trận phức tạp.
- **Không tự xây gọi Thoại/Video:** Phiên bản V1 tập trung vào nhắn tin kinh doanh bất đồng bộ bằng văn bản.
- **Không dùng Iframe:** Ứng dụng Desktop tải trực tiếp Web SPA thống nhất.

---

## 2. Thanh App Rail Dọc Thống Nhất (Tái cấu trúc Web Shell)

Menu chuyển ứng dụng thả xuống ở góc trên trái được thay bằng thanh App Rail dọc cố định.

- **Lõi AI-Native (Luồng chủ động của Vy):** Vy (Everything / Luồng chủ động) là mục hiển thị hàng đầu trên App Rail, nằm trên hoặc bên cạnh Messenger, không bao giờ là một công cụ phụ. Khi mở ra, màn hình sẽ hiển thị ngữ cảnh theo thời gian thực, các bất thường, bản nháp, bản ghi dữ liệu Ludy (chứng từ, cơ hội CRM, hợp đồng eSign) và các thẻ quyết định tương tác ngay trong luồng hội thoại.
- **Ứng dụng:** Vy, Messenger, Collaboration, Finance, CRM, Marketing, eSign, HRM, Analytics.
- **Tương tác:** Chuyển đổi ứng dụng chỉ với 1 click.
- **Thông báo:** Các chấm đỏ thông báo (badge) thống nhất trên icon của rail.
- **Chế độ:** Hỗ trợ thu gọn và mở rộng để tập trung làm việc.
- **Mobile:** Giao diện mobile responsive chuyển rail thành thanh điều hướng dưới đáy hoặc ngăn kéo (drawer).

---

## 3. Không gian làm việc Vy Luôn Bật & Cột Phải Thống Nhất

Theo `DESIGN.md` Mục 1.1 (cập nhật 2026-12-28, #13378), Vy vẫn là trợ lý hỏi đáp cấp cao nhất và điều phối xuyên suốt các ứng dụng chuyên môn (còn trong Ludy Messenger người dùng có thể `@mention` trực tiếp các đồng nghiệp AI đã thuê để giao việc gọn trong luồng trả lời).

- **Cột "Công việc & Hoạt động" hợp nhất ở bên phải:**
  - **Trạng thái & Bộ lọc:** "Tất cả", "Cần anh quyết" (màu đỏ), "Sẵn sàng duyệt" (màu xanh lá cho các bản nháp đã được chuẩn bị bởi Ly, Dy, Uy, Ky), "Đề xuất" (kèm nút "Bắt đầu" 1 click), và "Đang theo dõi" (các nhiệm vụ chạy ngầm).
  - **Hiển thị chi tiết Công việc minh bạch:** Khi click vào bất kỳ công việc nào được đề xuất hoặc nháp, màn hình hiển thị chính xác các nguồn dữ liệu Ludy đã đọc, kế hoạch từng bước cụ thể (1 -> 2 -> 3) và một hành động "Bắt đầu công việc" hoặc "Duyệt" duy nhất, hoàn toàn không có sự khó hiểu (zero black-box magic).
- **Theo dõi ngầm / Luồng dữ liệu không gian (Space Threads) liên tục:** Hỗ trợ các luồng theo dõi chủ động ở cấp độ tổ chức hoặc ứng dụng với các chấm chú ý trực tiếp (ví dụ: biến động dòng tiền, hợp đồng sắp hết hạn, chi phí quảng cáo thay đổi) chạy liên tục ngầm và chỉ hiện "Cần anh quyết" hoặc "Sẵn sàng duyệt" khi thực sự cần con người đánh giá.

---

## 4. Module Ludy Messenger (Tích hợp Kinh doanh Sâu)

Messenger được tích hợp AI tự nhiên theo `DESIGN.md` Mục 1.1 (cập nhật 2026-12-28, #13378): các ứng dụng chuyên môn giữ nguyên sự gọn gàng (không thêm khung chat riêng cho từng đồng nghiệp AI), còn ngay trong Messenger người dùng có thể `@mention` bất kỳ đồng nghiệp người thật hoặc đồng nghiệp AI nào (`@Vy`, `@Ly`, `@Uy`, `@Dy`) từ một menu `@mention` thống nhất.

- **Cấu trúc:** Kênh toàn công ty, phòng ban, dự án và Tin nhắn trực tiếp (DMs).
- **Liên kết sâu:** Luồng tin nhắn đính kèm trực tiếp chứng từ Tài chính, cơ hội CRM, tài liệu eSign, và Công việc dưới dạng thẻ tương tác thay vì ảnh chụp màn hình tĩnh.
- **Tích hợp AI:** Các kênh nhóm, tin nhắn trực tiếp, luồng tin đính kèm đối tượng, thẻ duyệt đơn 1-click và cơ chế `@mention` thống nhất (`@Vy`, `@Ly`, `@Uy`, `@Dy` cùng đồng nghiệp trong nhóm) chia sẻ cùng dữ liệu nguồn và chung cột "Công việc & Hoạt động". Không copy paste ảnh chụp màn hình, không có danh sách 5 bot phân mảnh, và tuyệt đối không spam: đồng nghiệp AI KHÔNG BAO GIỜ tự chen ngang hay gửi tin khi chưa được gọi, mà CHỈ phản hồi gọn trong luồng trả lời (thread) khi được người dùng `@mention` trực tiếp (tác vụ nội bộ R0/R1 tự chạy có dấu vết; tác vụ R2/R3 liên quan tiền/gửi ra ngoài/chi tiêu đăng thẻ Đề xuất Phê duyệt 1-click; đồng nghiệp chưa thuê/đang tắt phản hồi gọn không tốn token). Vy vẫn là trợ lý hỏi đáp cấp cao nhất và điều phối xuyên suốt các ứng dụng chuyên môn.
- **Bảo mật & Realtime:** Cách ly nghiêm ngặt qua `org_id` và RLS. Truyền tải realtime dùng SSE/WebSocket qua Postgres LISTEN hoặc outbox pattern.
- **Mặc định:** Công ty 1 người mặc định thấy giao diện tinh gọn (Vy + luồng tin).
- **Mobile:** Kế hoạch thông báo push trên mobile qua `apps/mobile`.

---

## 5. Đóng gói Desktop Client (`apps/desktop`)

Electron shell `apps/desktop` mang lại trải nghiệm native của hệ điều hành:
- **Cốt lõi:** Tải trực tiếp Web SPA (không iframe).
- **Thông báo:** Thông báo native của hệ điều hành cho Messenger.
- **Badge:** Chấm thông báo trên Dock và Khay hệ thống (Tray).
- **Phím tắt:** Phím tắt toàn cục (ví dụ: tạo nhanh, tìm kiếm).
- **Xác thực:** Xác thực PKCE qua kho khóa của hệ điều hành (keystore).
- **Cập nhật:** Tự động cập nhật có chữ ký số.

---

## 6. Lộ trình Triển khai Theo Giai đoạn

```mermaid
flowchart TD
    Phase1["Giai đoạn 1: Nền tảng (Sau Public Beta)"] --> Phase2["Giai đoạn 2: Cốt lõi Messenger"]
    Phase2 --> Phase3["Giai đoạn 3: Hoàn thiện & Mobile"]

    subgraph Phase1
        A["App Rail"]
        B["Không gian Vy toàn màn hình"]
        C["Desktop Shell (`apps/desktop`)"]
    end

    subgraph Phase2
        D["Kênh & Tin nhắn trực tiếp"]
        E["Luồng tin đính kèm đối tượng"]
        F["Thẻ duyệt đơn & `@mention` thống nhất (`@Vy`, `@Ly`, `@Uy`, `@Dy`)"]
    end

    subgraph Phase3
        G["Push Mobile (`apps/mobile`)"]
        H["Tìm kiếm nâng cao & Tệp đính kèm"]
    end
```