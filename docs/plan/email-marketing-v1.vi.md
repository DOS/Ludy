# Email Marketing V1 (Ứng dụng Marketing / Đồng nghiệp AI Uy): Bản thiết kế cho chủ sở hữu

> **Trạng thái: Đang đề xuất (Proposed)** - chờ anh JOY duyệt 4 quyết định `D-1` đến `D-4` trước khi mở các issue lập trình. Ngày: 2026-12-14. Issue: [#8779](https://github.com/DOS/Ludy/issues/8779). Tuyến: `line:platform`, `priority:P1`.
>
> Bản kế hoạch chi tiết tiếng Anh: [email-marketing-v1.md](email-marketing-v1.md). Tham chiếu liên quan: [email.md](email.md), [ADR-0034](../adr/0034-outbound-email.md), [ADR-0018](../adr/0018-untrusted-content.md), [ADR-0053](../adr/0053-per-org-app-enablement.md), [DESIGN.md](../../DESIGN.md) (mục 1.1) và [scope.md](../product/scope.md).

Giải thích nhanh thuật ngữ kỹ thuật (lần đầu sử dụng):
- **SPF / DKIM / DMARC:** Ba bản ghi xác thực tên miền (DNS) chứng minh tổ chức là chủ hợp pháp của tên miền gửi email, giúp email vào hộp thư chính thay vì bị Gmail/Outlook đánh dấu là thư rác.
- **ESP (`Email Service Provider`):** Nhà cung cấp dịch vụ gửi email chuyên dụng như **Resend**, **Amazon SES** hoặc **Postmark**, giúp đảm bảo tỷ lệ vào hộp thư đến cao và báo lại thư bị trả về (bounce) hoặc bị báo cáo rác (complaint).
- **Danh sách chặn gửi (`mail_suppression`):** Danh sách khóa tự động theo từng tổ chức (`org_id`) cho những địa chỉ email đã hủy đăng ký, báo cáo rác hoặc không tồn tại (`hard bounce`). Địa chỉ được lưu dưới dạng mã băm bảo mật (`to_hash`) nên ngay cả khi xóa dữ liệu khách theo luật bảo vệ dữ liệu cá nhân (PDPL), hệ thống vẫn không gửi nhầm lại.
- **Hủy đăng ký 1 chạm (`RFC 8058`):** Nút hủy đăng ký hiển thị ngay trên thanh tiêu đề của Gmail/Apple Mail kèm liên kết tiếng Việt/tiếng Anh ở chân email; khách bấm 1 lần là ngừng nhận tin ngay, không cần đăng nhập.
- **Cổng duyệt người thật (`R2 approval`):** Bước bắt buộc một thành viên là người thật (`owner` hoặc `admin`) xem lại đúng phiên bản cuối cùng của chiến dịch và bấm duyệt trước khi gửi hàng loạt; AI không bao giờ tự ý gửi.
- **Cách ly tổ chức (`org_id` & `RLS`):** Cơ chế bảo mật mức hàng trong cơ sở dữ liệu (`Row-Level Security`), đảm bảo dữ liệu danh sách khách hàng, chiến dịch và báo cáo của công ty này tuyệt đối không bao giờ lộ sang công ty khác.

---

## 1. Mục tiêu cho OPC / SME Việt Nam & Phạm vi không làm ở V1

### 1.1 Mục tiêu sản phẩm

Hộ kinh doanh, công ty một thành viên (OPC) và doanh nghiệp vừa và nhỏ (SME) tại Việt Nam đều cần gửi email định kỳ hàng tháng cho khách hàng: thông báo ưu đãi theo mùa, ra mắt sản phẩm/dịch vụ mới, bản tin chăm sóc khách hàng. Hiện tại họ phải xuất file Excel/CSV sang công cụ ngoài (Mailchimp, Brevo) rất dễ lệch dữ liệu CRM, hoặc gửi BCC thủ công bằng Gmail dễ rơi vào hòm thư rác và vi phạm quy định chống thư rác.

**Email Marketing V1** mang lát cắt gọn nhẹ, dễ dùng nhất vào ngay trong **Ludy Engage -> Marketing** (cùng đồng nghiệp AI **Uy**), chạy trên đường ống gửi email chuẩn của nhân hệ thống (`ADR-0034`):

1. **Nhóm người nhận lấy trực tiếp từ CRM (`party`):** Chọn khách hàng theo thẻ (`tag`), giai đoạn bán hàng hoặc danh sách tĩnh; hệ thống tự lọc những người có email hợp lệ, đã đồng ý nhận tin (`opt-in`) và không nằm trong danh sách chặn gửi.
2. **Trình soạn thảo Markdown / khối nội dung sạch gọn + Mẫu tiếng Việt cho SME:** Không cần biết thiết kế phức tạp; chọn mẫu có sẵn (Ưu đãi tháng, Ra mắt sản phẩm, Bản tin khách hàng, Chăm sóc khách cũ), sửa chữ/nút bấm/hình ảnh, xem trước an toàn và gửi thử cho chính mình.
3. **Bắt buộc có Hủy đăng ký 1 chạm + Danh sách chặn gửi theo từng tổ chức:** Mọi email marketing đều gắn nút hủy đăng ký 1 chạm (`RFC 8058`) và chân trang song ngữ Việt - Anh; mọi địa chỉ lỗi (`hard bounce`), báo cáo rác (`complaint`) hoặc hủy đăng ký đều bị chặn vĩnh viễn ở cấp tổ chức trước khi gọi nhà cung cấp gửi thư.
4. **Xác thực tên miền gửi (SPF/DKIM/DMARC) qua ESP uy tín:** Bắt buộc gửi qua nhà cung cấp chuyên dụng (**Resend**, **Amazon SES** hoặc **Postmark**), tuyệt đối không dùng máy chủ SMTP tự dựng thô để gửi hàng loạt trên môi trường thật (chỉ dùng Mailpit khi chạy thử cục bộ bằng `docker compose`).
5. **Bắt buộc người thật duyệt trước khi gửi + Giới hạn gửi mỗi ngày + Số liệu rõ ràng:** Không ai (và không AI nào) gửi hàng loạt khi chưa có bước duyệt `R2`; có giới hạn gửi theo ngày để bảo vệ uy tín tên miền, tự động tạm dừng nếu tỷ lệ lỗi/báo rác vượt ngưỡng, và bảng thống kê lượt gửi, lượt đến, lượt mở, lượt bấm liên kết.

### 1.2 Những phần cố tình KHÔNG làm ở V1 (để vào Icebox)

Để một chủ doanh nghiệp có thể dùng ngay với thiết lập mặc định mà không bị ngợp, V1 loại bỏ rõ các tính năng cồng kềnh của doanh nghiệp lớn:
- **Không làm trình kéo thả luồng tự động hóa phức tạp** (bảng vẽ nối node trực quan).
- **Không làm cây gửi chuỗi email nhiều nhánh điều kiện (multi-branch enterprise drip trees).**
- **Không làm cụm IP gửi riêng (`dedicated IP pools`)** hay bảng điều khiển đa khách hàng kiểu agency lớn.
- **Không hỗ trợ gửi email lạnh (`cold outreach`)** hoặc nhập danh sách mua/thu thập không có sự đồng ý của khách hàng.
- **Không cho chèn mã HTML thô hay JavaScript** trong nội dung email (tránh vỡ giao diện và lỗ hổng bảo mật).

---

## 2. Trải nghiệm V1 gọn nhất cho người dùng (1 người dùng ngay, không cần cài đặt phức tạp)

1. **Bước 1 - Kết nối tên miền gửi (1 lần duy nhất):** Nhập tên miền (ví dụ `mail.congty.vn`), dán 3 bản ghi SPF, DKIM, DMARC theo hướng dẫn. Hệ thống tự kiểm tra hàng ngày; nếu bản ghi hỏng sẽ tự dừng gửi và báo chủ sở hữu.
2. **Bước 2 - Chọn nhóm khách hàng từ CRM:** Chọn theo thẻ/giai đoạn CRM (ví dụ: *"Khách đã mua hàng"*). Màn hình báo rõ: tổng số khách khớp điều kiện, số người đủ điều kiện gửi (đã đồng ý nhận tin), và số người tự động loại trừ (chưa đồng ý / đã hủy / bị lỗi email).
3. **Bước 3 - Soạn email từ mẫu SME Việt Nam:** Soạn bằng Markdown hoặc khối văn bản/nút bấm/ảnh gọn gàng; mặc định gắn tiền tố `[QC]` cho email quảng cáo (tuân thủ Nghị định 91/2020/NĐ-CP) và chân trang cố định có tên, địa chỉ doanh nghiệp và nút hủy đăng ký.
4. **Bước 4 - Gửi thử & Duyệt (`R2 approval`):** Gửi thử về email của mình để kiểm tra hiển thị. Khi ưng ý, bấm gửi duyệt; chủ sở hữu hoặc quản trị viên bấm **Duyệt** đúng phiên bản đó (nếu sửa nội dung sau khi duyệt, bản duyệt cũ tự hủy và phải duyệt lại).
5. **Bước 5 - Gửi giãn nhịp & Theo dõi báo cáo:** Hệ thống tự xếp hàng gửi giãn nhịp trong giới hạn ngày của tổ chức, tối đa 3 email marketing/24 giờ cho mỗi người nhận, và tổng hợp số liệu: Đã gửi, Đã nhận, Bị trả về (Bounce), Báo rác (Complaint), Hủy đăng ký, Lượt bấm liên kết (và Lượt mở tùy theo quyết định `D-2`).

---

## 3. Vai trò của đồng nghiệp AI Uy (trong ứng dụng Marketing)

Theo [DESIGN.md](../../DESIGN.md) mục 1.1, **Uy** là đồng nghiệp AI vận hành mảng Marketing của Ludy Engage (không gọi là "trợ lý" và không tạo hộp chat riêng; **Vy** vẫn là đầu mối hỏi đáp và giao việc duy nhất toàn hệ thống). Trong màn hình Email Marketing, Uy làm 3 việc cụ thể:

1. **Viết nháp tiêu đề và nội dung tiếng Việt cho SME:** Từ vài dòng mô tả ngắn về chương trình ưu đãi hoặc tin mới, Uy gợi ý 3 phương án tiêu đề (giữ đúng quy định `[QC]`) và bản nháp nội dung mạch lạc, tự nhiên cho khách hàng Việt Nam.
2. **Gợi ý nhóm người nhận từ thẻ CRM:** Uy đọc danh sách thẻ và giai đoạn có sẵn trong CRM để đề xuất bộ lọc khách hàng phù hợp kèm ước tính số người đủ điều kiện nhận tin.
3. **Tóm tắt hiệu quả sau khi gửi:** Sau khi chiến dịch chạy xong, Uy đọc số liệu tổng hợp và viết 3-4 dòng nhận xét dễ hiểu bằng tiếng Việt (điểm tốt, cảnh báo tỷ lệ lỗi/hủy đăng ký nếu có, gợi ý cải thiện cho lần gửi sau).

**Nguyên tắc an toàn & chạy độc lập không cần AI:**
- Mọi lượt gọi AI của Uy đều đi qua đồng hồ ngân sách AI (`AI_FEATURES` / `metered`).
- Mọi nội dung Uy viết đều bị đánh dấu là bản nháp chưa tin cậy (`tainted`, `ADR-0018`): Uy **tuyệt đối không có quyền** bấm duyệt hay tự lên lịch gửi.
- **Khi tắt AI hoặc hết ngân sách:** Toàn bộ quy trình chọn nhóm CRM, dùng mẫu có sẵn, soạn thảo, gửi thử, duyệt, gửi hàng loạt, hủy đăng ký và xem báo cáo vẫn chạy 100% bình thường.

---

## 4. Kiến trúc cách ly dữ liệu (`org_id`, RLS) & Phác thảo bảng dữ liệu

Mọi thao tác ghi dữ liệu đều đi qua một cửa duy nhất (`Runtime.execute()`), và mọi bảng dữ liệu của tổ chức đều tuân thủ chặt chẽ chuẩn bảo mật Ludy: có cột `org_id`, khóa chính ghép `PRIMARY KEY (org_id, id)`, khóa ngoại dẫn đầu bằng `org_id`, và bật cách ly hàng `ludy_kernel.apply_tenant_rls`:

- **Tái sử dụng lõi hệ thống (`ludy_kernel`):**
  - `party` & `contact_point`: hồ sơ khách hàng CRM và địa chỉ email đã chuẩn hóa.
  - `mail_message`: ghi nhận từng email gửi đi (`stream = 'marketing'`, `to_hash`, trạng thái, mã nhà cung cấp, chống gửi trùng khi mất mạng).
  - `mail_suppression`: danh sách chặn gửi theo `org_id` và `to_hash` (không bao giờ xóa, giữ an toàn sau khi xóa dữ liệu PDPL).
  - `mail_event`: nhật ký sự kiện từ webhook của ESP (đã nhận, lỗi gửi, báo rác, hủy đăng ký, bấm liên kết).
- **Bảng nghiệp vụ Email Marketing (`ludy_email`):**
  - `sender_domain`: tên miền gửi của tổ chức và trạng thái xác thực SPF/DKIM/DMARC.
  - `topic`, `subscription`, `consent_event`: chủ đề nhận tin (tạo sẵn 1 chủ đề mặc định *"Bản tin & Ưu đãi"* để dùng ngay), trạng thái đăng ký và lịch sử đồng ý nhận tin chỉ thêm mới (`append-only`).
  - `audience`: danh sách tĩnh và bộ lọc động nối trực tiếp với `party` trong CRM.
  - `template` & `template_version`: bộ mẫu SME tiếng Việt có sẵn và mẫu riêng của tổ chức.
  - `campaign` & `campaign_recipient`: nội dung chiến dịch, số phiên bản (`revision`), thông tin người duyệt `R2`, lịch gửi và danh sách người nhận chốt tại thời điểm gửi.
  - `marketing_setting`: thiết lập mặc định của tổ chức (bật/tắt `[QC]`, giới hạn gửi/ngày, ngưỡng duyệt 2 người, tùy chọn theo dõi bấm/mở).

---

## 5. 4 quyết định chờ anh JOY chốt trước khi lập trình (`D-1` đến `D-4`)

Đội sẽ chưa mở issue lập trình hay viết mã chạy cho đến khi anh JOY chốt 4 lựa chọn dưới đây qua hộp thoại xác nhận:

| # | Quyết định | Phương án khuyên dùng (A) | Phương án thay thế | Tác động |
| --- | --- | --- | --- | --- |
| **D-1** | **Nhà cung cấp gửi email (ESP) mặc định cho Ludy Cloud V1:** Chọn bên nào làm mặc định? | **(A) Resend làm mặc định cho Cloud V1** (cài tên miền nhanh, webhook gọn, mã kết nối đã có sẵn trong `@ludy/mail`), đồng thời hỗ trợ **Amazon SES** cho nhu cầu gửi lớn giá rẻ (cục bộ dùng Mailpit) | **(B)** Amazon SES làm mặc định (giá rẻ nhất khi gửi rất lớn nhưng cài đặt AWS/xin mở khóa sandbox phức tạp hơn); **(C)** Postmark làm mặc định (uy tín giao thư cao nhưng chi phí cao hơn) | Quyết định luồng cài đặt tên miền mặc định và cấu hình Cloud ngay từ đầu. |
| **D-2** | **Theo dõi tỷ lệ mở email (`open tracking`) trong V1:** Có gắn điểm ảnh theo dõi lượt mở không? | **(A) Tùy chọn bật theo từng tổ chức, MẶC ĐỊNH TẮT** (khớp `ADR-0034`; mặc định đo chính xác lượt đến, lỗi, báo rác, hủy đăng ký và lượt bấm liên kết khi bật; tổ chức nào muốn xem lượt mở có thể tự bật kèm ghi chú sai số từ Apple Mail) | **(B)** Mặc định BẬT cho mọi chiến dịch (quen mắt với người làm marketing nhưng dễ sai số do Apple Mail và nhạy cảm hơn với bộ lọc rác); **(C)** Không làm tính năng đo lượt mở ở V1 | Cân bằng giữa nhu cầu xem báo cáo của SME, độ sạch khi vào hộp thư đến và tối giản dữ liệu cá nhân theo PDPL. |
| **D-3** | **Giới hạn gửi mỗi ngày & Ngưỡng duyệt 2 người:** Đặt mức mặc định nào để bảo vệ tên miền mới? | **(A) Giới hạn khởi động 500 email/ngày mỗi tổ chức** (tự mở lên 2.000/ngày sau 7 ngày gửi sạch) + **bắt buộc người thật duyệt `R2` mọi chiến dịch** (1 người duyệt cho hộ/đội nhỏ; tự bật duyệt 2 người khi gửi trên 500 người và tổ chức có từ 2 quản trị viên trở lên) | **(B)** Mở thẳng 2.000 email/ngày ngay từ ngày đầu; **(C)** Khóa cứng 200 email/ngày trong giai đoạn pilot và xin mở thủ công | Bảo vệ uy tín tên miền/IP chung mà không làm phiền chủ doanh nghiệp một người (OPC). |
| **D-4** | **Nhãn `[QC]` theo Nghị định 91 & Mức kiểm soát đồng ý nhận tin (`opt-in`):** Đặt mặc định thế nào? | **(A) Mặc định BẬT tiền tố `[QC]`** (cho phép tắt với bản tin không mang tính quảng cáo) + **cho phép 1 bước đồng ý (`single opt-in`) có lưu nguồn/thời điểm** cho khách CRM hiện có + **tùy chọn xác nhận 2 bước (`double opt-in`)** cho biểu mẫu đăng ký công khai (hủy 1 chạm luôn bắt buộc) | **(B)** Bắt buộc xác nhận 2 bước (`double opt-in`) cho tất cả mọi người kể cả khách CRM cũ; **(C)** Mặc định TẮT tiền tố `[QC]` | Giúp SME Việt Nam tuân thủ Nghị định 91/2020/NĐ-CP và luật PDPL mà vẫn gửi được ngay cho tập khách hàng hiện có. |
