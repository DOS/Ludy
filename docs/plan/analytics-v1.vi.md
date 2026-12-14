# Analytics V1 (Ứng dụng Phân tích bật/tắt theo tổ chức & Đồng nghiệp AI Data Analyst): Bản thiết kế cho chủ sở hữu

> **Trạng thái: Đề xuất (Chờ anh JOY chốt 4 quyết định `D-1` đến `D-4`).** Ngày: 2026-12-14. Issue: [#8804](https://github.com/DOS/Ludy/issues/8804). Tuyến: `line:platform`, `priority:P1`.
>
> Bản kế hoạch chi tiết tiếng Anh: [analytics-v1.md](analytics-v1.md). Tham chiếu liên quan: [ADR-0018](../adr/0018-untrusted-content.md), [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md), [ADR-0031](../adr/0031-module-enablement.md), [ADR-0040](../adr/0040-ads-read-only-sources.md), [ADR-0053](../adr/0053-per-org-app-enablement.md), [DESIGN.md](../../DESIGN.md) (mục 1.1) và [scope.md](../product/scope.md).

Giải thích nhanh thuật ngữ kỹ thuật (lần đầu sử dụng):
- **Tổng hợp số liệu theo ngày (`Daily Summary Rollups`):** Thay vì kéo hàng triệu dòng nhật ký thao tác thô (`raw event logs`) về máy chủ Ludy, hệ thống chỉ kéo định kỳ các con số đã cộng gộp theo ngày (ví dụ: tổng chi tiêu quảng cáo, lượt cài đặt, người dùng hoạt động theo ngày), giữ cho cơ sở dữ liệu kế toán gọn nhẹ và nhanh.
- **Truy vấn trực tiếp chỉ đọc (`Read-Only Live Query Push-Down`):** Khi doanh nghiệp đã có kho dữ liệu sẵn (như **BigQuery**, **PostgreSQL** hoặc **ClickHouse**), Ludy gửi câu lệnh đọc (`SELECT`) trực tiếp sang kho đó thay vì sao chép dữ liệu thô về Ludy.
- **Trần dung lượng quét (`maximumBytesBilled`):** Giới hạn cứng số gigabyte tối đa mà một câu truy vấn BigQuery được phép quét (ví dụ 1 GiB/lần), ngăn hoàn toàn rủi ro phát sinh hóa đơn BigQuery ngoài ý muốn.
- **Niêm phong thông tin kết nối (`Credential Sealing`):** Khóa API / khóa tài khoản dịch vụ kho dữ liệu được mã hóa lưu trữ theo chuẩn lõi của Ludy, không bao giờ trả về trình duyệt hay ghi vào nhật ký.
- **Cách ly tổ chức (`org_id` & `RLS`):** Cơ chế bảo mật mức hàng trong cơ sở dữ liệu (`Row-Level Security`), đảm bảo số liệu kinh doanh và kho dữ liệu của công ty này tuyệt đối không bao giờ lộ sang công ty khác.

---

## 1. Mục tiêu cho OPC / SME Việt Nam & Phạm vi không làm ở V1

### 1.1 Mục tiêu sản phẩm

Công ty một thành viên (OPC) và doanh nghiệp vừa và nhỏ (SME) tại Việt Nam, bao gồm các đội ngũ SaaS, ứng dụng di động, cửa hàng thương mại điện tử và studio game độc lập (khoảng 3 đến 20 người, ví dụ studio 5 người), cần xem sức khỏe kinh doanh và sản phẩm mỗi tuần/tháng nhưng **không có nhân sự Data Analyst hay Data Ops riêng**. Hiện tại chủ doanh nghiệp phải mở nhiều công cụ rời rạc (sao kê ngân hàng, sổ kế toán, Meta/Google/TikTok Ads, GA4, App Store Connect, hoặc bảng BigQuery) rồi tự ghép tay vào bảng tính để trả lời câu hỏi đơn giản như *"ROAS và LTV/CAC thực thu tháng này bao nhiêu?"* hay *"Vì sao lượng khách trả phí tuần rồi giảm?"*

**Analytics V1** mang đến một ứng dụng phân tích gọn nhẹ, **bật/tắt theo từng tổ chức** (`analytics`, mặc định TẮT với hộ kinh doanh/dịch vụ truyền thống để giao diện không bị rối, bật chỉ bằng 1 chạm trong Cài đặt -> Ứng dụng & Phân hệ theo `ADR-0053`), dùng **kiến trúc dữ liệu lai 2 tầng** kèm phương án dự phòng siêu nhẹ:

1. **Phân tích kinh doanh liên ứng dụng không cần cài đặt (Dữ liệu nội bộ Ludy):** Vừa bật lên là có ngay bảng chỉ số điều hành: doanh thu thực thu / sổ sách (Tài chính), chi phí quảng cáo và chiến dịch (Marketing), phễu cơ hội bán hàng (CRM), ROAS, CAC và LTV trên cùng mã tổ chức `org_id` và hồ sơ khách hàng `party`.
2. **Tầng 1 - Tổng hợp số liệu theo ngày (`Daily Summary Rollups`):** Tự động kéo định kỳ các chỉ số đã tổng hợp theo ngày (hoặc tùy chọn theo giờ) từ API của nền tảng ngoài (**GA4**, **AppsFlyer**, **Unity Analytics**, **Meta / Google / TikTok Ads**, **App Store Connect / Google Play Console**) vào bảng PostgreSQL gọn nhẹ của Ludy. **Tuyệt đối không kéo nhật ký sự kiện thô (`raw clickstream`)** làm phình cơ sở dữ liệu kế toán.
3. **Tầng 2 - Truy vấn trực tiếp chỉ đọc (`Read-Only Live Query Push-Down`):** Dành cho đội SaaS/app/game đã có sẵn **BigQuery** hoặc kho **PostgreSQL / ClickHouse** bên ngoài. Ludy chạy truy vấn chỉ đọc (`SELECT`) trực tiếp sang kho của họ với bộ lọc chặn tuyệt đối lệnh ghi/xóa, giới hạn thời gian chạy (`statement_timeout`), niêm phong khóa kết nối và trần dung lượng quét (`maximumBytesBilled`). Không sao chép bảng dữ liệu thô về Ludy.
4. **Phương án dự phòng siêu nhẹ (Webhook tổng hợp + Tải tệp CSV):** Dành cho doanh nghiệp nhỏ chưa có API phân tích hay kho dữ liệu: có cổng webhook/SDK đơn giản nhận sự kiện sản phẩm mức nhẹ hoặc số liệu tổng hợp (tự cộng gộp thành DAU/MAU, phễu đăng ký -> trả phí, tỷ lệ giữ chân D1/D7/D30 với bộ đệm thô tự xóa sau tối đa 90 ngày) và nút tải tệp CSV/bảng tính lên xem biểu đồ ngay.
5. **Đồng nghiệp AI Data Analyst (điều phối qua Vy):** Tuân thủ tuyệt đối mô hình **chỉ hỏi Vy** ([DESIGN.md](../../DESIGN.md) mục 1.1, quyết định 2026-12-12): người dùng hỏi **Vy** bằng tiếng Việt tự nhiên; Vy giao việc cho đồng nghiệp AI mảng Phân tích chạy truy vấn chỉ đọc có tham số an toàn, vẽ biểu đồ và báo bất thường theo ngày/tuần.

### 1.2 Những phần cố tình KHÔNG làm ở V1 (để sang V2 / Icebox)

Để chủ doanh nghiệp dùng ngay không bị ngợp bởi thuật ngữ kỹ thuật và giữ `docker compose up` chạy mượt trên máy nhỏ:
- **Không kéo sự kiện thô quy mô lớn của game/app** (hàng triệu sự kiện/ngày cần hạ tầng ClickHouse / DuckDB / R2 Iceberg riêng -> để sang V2).
- **Không bày giao diện Data Ops kiểu doanh nghiệp lớn:** Tuyệt đối không đưa các mục rối rắm như `"Data Model"` hay `"Event Management"` vào thanh điều hướng mặc định.
- **Không hợp nhất đa pháp nhân tập đoàn** hay bảng điều khiển BI cho agency quản lý nhiều công ty khách.
- **Không chạy lệnh ghi/sửa/xóa dữ liệu** sang kho dữ liệu bên ngoài.
- **Không tạo hộp chat riêng** hay nút `"Hỏi <đồng nghiệp>"`: mọi câu hỏi hội thoại đều đi qua **Vy**.

---

## 2. Trải nghiệm gọn nhẹ & Kiến trúc lai 2 tầng

### 2.1 Giao diện mở dần theo nhu cầu (chỉ 4 mục rõ ràng)

Khi bật `analytics`, thanh bên chỉ có 4 mục dùng ngôn ngữ kinh doanh dễ hiểu:
1. **Tổng quan:** Chỉ số kinh doanh hợp nhất (Doanh thu thực thu & sổ sách, Chi phí quảng cáo, Phễu CRM, ROAS, CAC, LTV) và thẻ cảnh báo bất thường.
2. **Sản phẩm & Phễu:** DAU/MAU, phễu chuyển đổi đăng ký -> trả phí và bảng giữ chân khách D1/D7/D30.
3. **Nguồn dữ liệu:** Một màn hình duy nhất quản lý dữ liệu nội bộ Ludy (luôn bật), kết nối API Tầng 1 (trạng thái đồng bộ, nút làm mới tay), kết nối kho dữ liệu Tầng 2 (kiểm tra kết nối, trần dung lượng quét), và tải CSV / lấy mã webhook.
4. **Báo cáo đã lưu:** Các biểu đồ và câu truy vấn chỉ đọc lưu sẵn để xem lại nhanh hàng tuần/tháng.

### 2.2 An toàn khi kết nối kho dữ liệu ngoài (Tầng 2)

- **Chặn tuyệt đối lệnh ghi/xóa:** Bộ kiểm tra SQL chỉ cho phép 1 câu lệnh `SELECT` duy nhất (chặn `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `COPY`, nhiều câu lệnh ghép bằng dấu `;`) và tự áp trần tối đa `1.000` dòng kết quả.
- **Khóa trần chi phí BigQuery & chống treo máy:** Luôn áp `maximumBytesBilled` (mặc định đề xuất 1 GiB/câu truy vấn, `D-3`) kèm trần tổng dung lượng quét theo ngày cho từng tổ chức (10 GiB/ngày); với PostgreSQL/ClickHouse ngoài luôn ép chế độ chỉ đọc (`READ ONLY`), giới hạn chạy tối đa 15 giây và chặn dải IP nội bộ chống tấn công SSRF.
- **Niêm phong khóa kết nối:** Tái sử dụng phong bì mã hóa chuẩn của Ludy (`apps/kernel/src/credentials.ts`), không bao giờ lộ ra trình duyệt hay file log.

---

## 3. Vai trò của đồng nghiệp AI Data Analyst (phối hợp qua Vy)

Theo [DESIGN.md](../../DESIGN.md) mục 1.1:
- **Vy là đầu mối trò chuyện duy nhất:** Người dùng hỏi Vy bằng tiếng Việt tự nhiên (ví dụ: *"Tháng này ROAS kênh nào tốt nhất, vì sao doanh thu tuần rồi giảm?"*).
- **Vy giao việc cho đồng nghiệp Phân tích** (tên đề xuất ở `D-1`, ví dụ **Ky**):
  1. **Truy vấn số liệu có tham số an toàn:** Chạy trên danh mục chỉ số chuẩn hóa (Tầng 1 + nội bộ Ludy) hoặc mẫu `SELECT` chỉ đọc đã qua kiểm duyệt (Tầng 2, có ước lượng dung lượng quét trước khi chạy) rồi trả về số liệu chính xác (tính tiền bằng `decimal.js`, không dùng số thực dấu phẩy động) và biểu đồ chỉ đọc.
  2. **Phát hiện & giải thích bất thường hàng ngày/tuần:** Thuật toán thống kê xác định điểm tăng/giảm bất thường trên `metric_daily`, sau đó AI chỉ viết 2-3 dòng giải thích dễ hiểu bằng tiếng Việt kèm thẻ ghi nhận `<CoworkerAttribution>`.
  3. **Tóm tắt điều hành tuần/tháng:** Ghép doanh thu thực thu từ Tài chính với chi tiêu Marketing và tỷ lệ giữ chân sản phẩm thành bản tóm tắt ngắn gọn.

**Nguyên tắc an toàn & chạy độc lập không cần AI:**
- Mọi lượt gọi AI đều đi qua đồng hồ ngân sách AI (`AI_FEATURES` / `metered`).
- Đầu ra của AI luôn bị coi là dữ liệu chưa tin cậy (`ADR-0018`): AI không bao giờ tự chạy SQL tùy tiện, không sửa dữ liệu Tài chính/CRM/Marketing và không tự thay đổi hạn mức quét.
- **Khi tắt AI hoặc hết ngân sách:** Toàn bộ bảng Tổng quan, biểu đồ Phễu/Giữ chân, kết nối Tầng 1, truy vấn chỉ đọc Tầng 2, tải CSV và webhook vẫn chạy 100% bình thường.

---

## 4. Kiến trúc dữ liệu (`org_id`, RLS) & Tự vận hành mã nguồn mở AGPL

- **Một cửa ghi duy nhất (`Runtime.execute()`):** Mọi thao tác lưu cấu hình nguồn, lưu biểu đồ, nhập CSV hay ghi bản tổng hợp đều qua nhân hệ thống; lệnh gọi API ngoài và truy vấn kho dữ liệu chạy nền ngoài giao dịch cơ sở dữ liệu.
- **Cách ly tổ chức chuẩn Ludy:** Mọi bảng trong `ludy_analytics` đều có `org_id`, khóa chính ghép `PRIMARY KEY (org_id, id)`, khóa ngoại dẫn đầu bằng `org_id`, bật `ludy_kernel.apply_tenant_rls`, và lưu tiền tệ bằng kiểu `NUMERIC` kèm `currency_code`.
- **Phác thảo bảng chính (`ludy_analytics`):**
  - `data_source`: danh sách nguồn kết nối Tầng 1, Tầng 2 và nguồn dự phòng (lịch đồng bộ, mã tham chiếu khóa đã niêm phong, trạng thái lỗi).
  - `metric_daily`: bảng tổng hợp chỉ số theo ngày (doanh thu, chi tiêu quảng cáo, cài đặt, người dùng hoạt động...).
  - `cohort_retention_daily`: bảng giữ chân khách D1/D7/D30 đã tính sẵn theo nhóm ngày đăng ký.
  - `light_event_buffer` & `ingest_token`: bộ đệm sự kiện webhook nhẹ (tự xóa sau 90 ngày sau khi đã cộng gộp) và mã xác thực webhook có thể thu hồi.
  - `saved_view`, `query_usage_daily` & `anomaly_alert`: biểu đồ chỉ đọc đã lưu, đồng hồ theo dõi dung lượng quét kho dữ liệu theo ngày và danh sách cảnh báo bất thường.
- **Chạy trọn vẹn bằng `docker compose up`:** Hoàn toàn mã nguồn mở AGPL, không phụ thuộc dịch vụ nội bộ của DOS (`ADR-0027`).

---

## 5. 4 quyết định cần anh JOY duyệt trước khi viết mã (`D-1` đến `D-4`)

| # | Quyết định | Các phương án (khuyến nghị đứng đầu) | Ảnh hưởng |
| --- | --- | --- | --- |
| **D-1** | **Tên ứng dụng & Tên đồng nghiệp AI** | 1. **(Khuyến nghị)** Ứng dụng: **Analytics / Phân tích** (`analytics`), đồng nghiệp AI: **Ky** (khớp quy ước tên 2 chữ cái kết thúc bằng `-y` cùng Vy, Ly, Dy, Uy; tổ chức có thể đổi tên).<br>2. Ứng dụng: **Data / Dữ liệu**, đồng nghiệp AI: **Ky** (hoặc **Ny**).<br>3. Ứng dụng: **Analytics / Phân tích**, không tạo đồng nghiệp riêng (Vy xử lý trực tiếp). | Chốt tên hiển thị trên thanh chuyển ứng dụng, mã phân hệ và danh sách đồng nghiệp AI. |
| **D-2** | **Thứ tự kết nối ở Đợt 1 (Wave 1)** | 1. **(Khuyến nghị)** **Đợt 1:** Dữ liệu nội bộ Ludy (Tài chính + CRM + Marketing) + **GA4** + **BigQuery** (truy vấn trực tiếp chỉ đọc) + **CSV / Webhook tổng hợp**; **Đợt 2:** AppsFlyer, Unity Analytics, App Store Connect / Google Play Console, PostgreSQL / ClickHouse ngoài.<br>2. **Đợt 1 rộng hơn:** Đưa luôn **AppsFlyer** và **Unity Analytics** vào Đợt 1 (thời gian làm Đợt 1 lâu hơn).<br>3. **Đợt 1 chỉ nội bộ:** Chỉ làm dữ liệu nội bộ Ludy + CSV/Webhook ở Đợt 1; đẩy GA4 và BigQuery sang Đợt 2. | Quyết định tốc độ ra mắt bản đầu tiên và nhóm khách hàng dùng được ngay. |
| **D-3** | **Trần dung lượng quét BigQuery mặc định** | 1. **(Khuyến nghị)** **1 GiB / câu truy vấn** (`maximumBytesBilled`) + **10 GiB / ngày** cho mỗi tổ chức (chủ tổ chức/quản trị viên tự chỉnh được trong cài đặt).<br>2. **500 MiB / câu truy vấn** + **5 GiB / ngày** (chặt chi phí hơn cho startup nhỏ).<br>3. **5 GiB / câu truy vấn** + **50 GiB / ngày** (thoáng hơn cho kho lớn, rủi ro hóa đơn BigQuery cao hơn). | Bảo vệ SME khỏi phát sinh hóa đơn BigQuery bất ngờ khi chạy báo cáo hoặc hỏi Vy. |
| **D-4** | **Tần suất làm mới & Thời gian lưu số liệu tổng hợp (Tầng 1)** | 1. **(Khuyến nghị)** **Làm mới theo ngày** (mặc định) + nút **làm mới thủ công** + tùy chọn bật **theo giờ** cho từng nguồn; lưu bảng tổng hợp **24 tháng** mặc định (bộ đệm webhook thô tối đa 90 ngày).<br>2. **Chỉ theo ngày** + làm mới thủ công; lưu **12 tháng** (nhẹ máy nhất nhưng không so sánh được nhiều năm).<br>3. **Mặc định theo giờ** cho mọi nguồn; lưu **36 tháng** (tốn hạn mức API ngoài và dung lượng Postgres hơn). | Cân bằng độ mới của số liệu, khả năng so sánh cùng kỳ năm trước và dung lượng máy chủ tự vận hành. |
