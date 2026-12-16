# Ludy Messenger và App Rail: Bản Đặc tả Thiết kế

> **Trạng thái: Đã duyệt (Quyết định của Owner ngày 2026-12-16).** Ngày: 2026-12-16. Issue: #9274. Nhóm: `line:platform`, `priority:P1`.
>
> Xây dựng dựa trên [DESIGN.md](../../DESIGN.md) (Mục 1.1 về chính sách chỉ dùng Vy & kiến trúc điều hướng), [scope.md](../product/scope.md) (Tiêu chí AI-first cho OPC/SME), và ADR-0055 (Desktop Client). Bản tiếng Anh: [ludy-messenger-and-rail.md](ludy-messenger-and-rail.md).

---

## 1. Mục tiêu, Sự phù hợp với OPC/SME và Các giới hạn

### 1.1 Mục tiêu Sản phẩm
Hợp nhất trải nghiệm Ludy thành một không gian làm việc hàng ngày thống nhất theo phong cách Lark. Chúng ta sẽ thay thế menu chuyển đổi ứng dụng cũ bằng thanh App Rail dọc cố định để chuyển đổi nhanh với 1 click, ra mắt Ludy Messenger để tích hợp sâu vào quy trình kinh doanh, thiết lập Không gian làm việc Vy luôn bật, và đóng gói tất cả trong một ứng dụng Desktop mang cảm giác native (`apps/desktop`).

### 1.2 Tiêu chí AI-First cho OPC/SME

| Tiêu chí | Yêu cầu | Cách thiết kế đáp ứng |
| --- | --- | --- |
| **1. Phù hợp** | Phục vụ công việc OPC/SME làm ít nhất mỗi tháng | Hợp nhất giao tiếp, duyệt đơn và chuyển đổi bối cảnh hàng ngày cho nhóm nhỏ. |
| **2. Cốt lõi** | Một người có thể dùng với thiết lập mặc định | Tổ chức 1 người chỉ thấy Vy và luồng duyệt đơn, không rườm rà; Messenger tự mở rộng khi có thêm người. |
| **3. Có phần AI** | Hành động của AI rõ ràng | Vy là kênh đồng nghiệp AI duy nhất và luôn túc trực. |
| **4. Người duyệt** | Người duyệt chi tiền, tin nhắn | Thẻ duyệt đơn 1-click giữ nguyên luồng duyệt của con người qua `Runtime.execute()`. |
| **5. Bảo mật** | Độc lập dữ liệu, chạy được `docker compose up` | Desktop app tải trực tiếp Web SPA; dữ liệu realtime qua SSE/WebSocket/Postgres LISTEN với `org_id` + RLS nghiêm ngặt. |

### 1.3 Các giới hạn (Non-Goals)
- **Không làm tính năng Doanh nghiệp lớn:** Không làm phân quyền ma trận phức tạp.
- **Không tự xây gọi Thoại/Video:** Phiên bản V1 tập trung vào nhắn tin kinh doanh bất đồng bộ bằng văn bản.
- **Không dùng Iframe:** Ứng dụng Desktop tải trực tiếp Web SPA thống nhất.

---

## 2. Thanh App Rail Dọc Thống Nhất (Tái cấu trúc Web Shell)

Menu chuyển ứng dụng thả xuống ở góc trên trái được thay bằng thanh App Rail dọc cố định.

- **Ứng dụng:** Messenger, Vy, Collaboration, Finance, CRM, Marketing, eSign, HRM, Analytics.
- **Tương tác:** Chuyển đổi ứng dụng chỉ với 1 click.
- **Thông báo:** Các chấm đỏ thông báo (badge) thống nhất trên icon của rail.
- **Chế độ:** Hỗ trợ thu gọn và mở rộng để tập trung làm việc.
- **Mobile:** Giao diện mobile responsive chuyển rail thành thanh điều hướng dưới đáy hoặc ngăn kéo (drawer).

---

## 3. Không gian làm việc Vy Luôn Bật

Theo `DESIGN.md` Mục 1.1, Vy là giao diện hỏi đáp và giao việc duy nhất mà người dùng tương tác trực tiếp.
- **Vị trí:** Vy nằm ngay dưới Messenger như một kênh cố định, hợp nhất các danh sách bot phân mảnh trước đây.
- **Tính năng:**
  - Luồng đề xuất công việc chủ động từ các đồng nghiệp AI.
  - Cột công việc ("Sẵn sàng duyệt", "Đề xuất", "Đã lên lịch").
  - Gọi `@Vy` trong các kênh nhóm để đưa Vy vào cuộc hội thoại của con người.

---

## 4. Module Ludy Messenger (Tích hợp Kinh doanh Sâu)

- **Cấu trúc:** Kênh toàn công ty, phòng ban, dự án và Tin nhắn trực tiếp (DMs).
- **Liên kết sâu:** Luồng tin nhắn đính kèm trực tiếp chứng từ Tài chính, cơ hội CRM, tài liệu eSign, và Công việc dưới dạng thẻ tương tác thay vì ảnh chụp màn hình tĩnh.
- **Duyệt đơn:** Thẻ duyệt đơn 1-click nhúng thẳng vào chat, thực thi qua `Runtime.execute()` để đảm bảo luồng ghi dữ liệu duy nhất.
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
        F["Thẻ duyệt đơn & `@Vy`"]
    end

    subgraph Phase3
        G["Push Mobile (`apps/mobile`)"]
        H["Tìm kiếm nâng cao & Tệp đính kèm"]
    end
```
