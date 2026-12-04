# Dịch vụ làm giàu dữ liệu doanh nghiệp (Ludy Cloud) và trích xuất người liên hệ an toàn pháp lý / BYOK (Ludy Engage) (#6362)

Trạng thái: **chỉ nghiên cứu và thiết kế, chưa xây dựng, chưa ký kết, chưa tạo tài khoản ngoài, chưa gọi thử API nhà cung cấp.** Lập ngày 2026-12-04 cho PO Ludy Engage (`po:agy`) theo quyết định chủ sở hữu ngày 2026-12-04 ([#6362](https://github.com/DOS/Ludy/issues/6362)). Bản đầy đủ chi tiết bằng tiếng Anh: [data-enrichment-service-2026.md](data-enrichment-service-2026.md). Tham chiếu liên quan: [crm.md mục 10](../plan/crm.md#10-owner-decision-2026-11-25-tax-code-fill-pre-meeting-research-signals) (`#4987`, Icebox `#4995`), [ludy-cloud-dos-claw.md](../plan/ludy-cloud-dos-claw.md) (`#5673`), [ADR-0018](../adr/0018-untrusted-content.md), [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md), và [scope.md](../product/scope.md).

Cách đọc: mọi thông số sản phẩm, giá, API và quy định pháp luật đều trích từ tệp đã đọc trực tiếp trong kho mã hoặc nguồn công khai kiểm tra ngày 2026-12-04. Mục ghi **"Chưa tìm thấy công khai"** nghĩa là trang công khai không nêu rõ (không phỏng đoán), và được đưa vào danh sách việc người dùng cần xác nhận trước khi làm.

---

## Tóm tắt đề xuất & Hiện trạng mã nguồn

### Những gì đã có sẵn trong `DOS/Ludy` (đã kiểm chứng trong mã nguồn)

Ba nhánh gọn của quyết định ngày 2026-11-25 ([crm.md mục 10](../plan/crm.md#10-owner-decision-2026-11-25-tax-code-fill-pre-meeting-research-signals)) đã được xây xong trong mã nguồn:

1. **Điền thông tin từ mã số thuế (`TC1` `#4988`, `TC2` `#4989`, `TC3` `#4990`):** Giao diện nhà cung cấp `TaxLookupProvider` trong [`packages/kernel/src/tax-lookup.ts`](../../packages/kernel/src/tax-lookup.ts) và adapter [`apps/kernel/src/tax-lookup-casso.ts`](../../apps/kernel/src/tax-lookup-casso.ts) hỗ trợ `TAX_LOOKUP_PROVIDER=off|casso` (mặc định `off`), lệnh `kernel.party.tax_lookup`, bộ nhớ đệm `ludy_kernel.tax_lookup_cache` (24 giờ khi thấy, 1 giờ khi không thấy, chặn mã 12 số trước khi gọi ra ngoài, tuyệt đối không lưu hộ kinh doanh), và tra cứu lô 50 dòng khi nhập danh bạ. Tài liệu [tự cài đặt](../self-host/README.md#L181) vẫn giữ khuyến nghị tắt `casso` cho tới khi có điều khoản văn bản từ Casso (`#62`, `#4988`).
2. **Nghiên cứu trước cuộc họp (`PM1` `#4991`, `PM2` `#4992`):** `crm.contact.meeting_facts` ([`modules/crm/src/meeting-facts.ts`](../../modules/crm/src/meeting-facts.ts)) gom thông tin cơ hội, báo giá, tóm tắt hóa đơn và tin nhắn theo quyền RLS. `PM2` ([`apps/kernel/src/crm-meeting-research-ai.ts`](../../apps/kernel/src/crm-meeting-research-ai.ts)) đọc tối đa 1 trang chủ công ty do thành viên xác nhận qua `guardedFetch` (HTTPS, 200 KB, 5 giây, không chuyển hướng, rào dữ liệu không tin cậy theo ADR-0018, không công cụ, đo qua `crm.meeting_research`) và từ chối toàn bộ bản tóm tắt nếu AI bịa số liệu hoặc tên.
3. **Tín hiệu nội bộ (`SG1` `#4993`, `SG2` `#4994`):** `crm.party.attention` ([`modules/crm/src/attention.ts`](../../modules/crm/src/attention.ts)) và trang chủ chỉ báo khi khách mở báo giá, mở tài liệu ký, hóa đơn quá hạn hoặc khách vừa nhắn lại.

### Kết luận chiến lược cho hai hướng

| Hướng | Phù hợp với OPC / SME Việt Nam | Tư thế pháp lý & điều khoản | Ranh giới kiến trúc | Đề xuất |
|---|---|---|---|---|
| **Hướng 1: Ludy Cloud - Dữ liệu & theo dõi doanh nghiệp VN** | **Cao** (ngăn xuất/nhận hóa đơn GTGT sai theo Nghị định 70/2025/NĐ-CP & 123/2020/NĐ-CP; cập nhật tên/địa chỉ trước khi báo giá hoặc xuất hóa đơn) | Pháp nhân công ty không phải dữ liệu cá nhân theo Luật `91/2025/QH15` Điều 2(1); **Hộ kinh doanh** gắn mã số thuế/tên cá nhân nên không được lưu đệm hay bán lại; cần thỏa thuận thương mại bằng văn bản từ Casso hoặc đối tác | Lõi mở AGPL giữ `TaxLookupProvider` + BYOK (mặc định `off`, `docker compose up` chạy độc lập không cần DOS); tầng riêng Ludy Cloud giữ hợp đồng thương mại, bộ đệm chung chỉ cho doanh nghiệp và gói tín dụng | **Làm Giai đoạn 2** (chờ thỏa thuận thương mại Casso/đối tác KYB + luật sư `#62`) |
| **Hướng 2A: Ludy Engage - Trích xuất chữ ký & hồ sơ tự nhiên** | **Cao** (giảm nhập tay CRM từ email khách gửi đến, lịch hẹn và khung chat) | **An toàn 100% theo Luật `91/2025/QH15`** khi chỉ đọc kênh do khách chủ động gửi tới công ty, chờ người duyệt 1 chạm, không cào dữ liệu lạnh bên ngoài | Nằm hoàn toàn trong lõi mở AGPL (`packages/agent` + đề xuất `ENGAGE_PROPOSALS` / `kernel.party.update`); tách được khi tắt AI, phần đọc ngữ nghĩa của `Dy` được rào theo ADR-0018 | **Làm Giai đoạn 1 trước** (không vướng hợp đồng bên thứ ba, dùng ngay hằng ngày) |
| **Hướng 2B: Ludy Engage - Tùy chọn BYOK (Apollo / Snov.io / Clay)** | **Thị trường ngách** (chỉ hợp SME Việt Nam bán B2B ra nước ngoài, không hợp quán/công ty nội địa) | Khách tự mang khóa trả phí của mình, tự chịu tiền cước và trách nhiệm bên kiểm soát + hồ sơ chuyển dữ liệu xuyên biên giới theo Luật `91/2025/QH15` | Mã hóa khóa theo từng công ty trong `vault.ts`, gọi qua `guardedRequest`, chỉ bấm theo từng người/nhóm nhỏ ra đề xuất (mặc định `off`) | **Để Giai đoạn 3** (chỉ làm khi có nhu cầu thật từ nhóm bán B2B quốc tế) |
| **Chợ bán dữ liệu cá nhân Việt Nam thu thập lại** | **Lệch chuẩn SME** | **Bị chặn / Từ chối:** mất quyền miễn trừ doanh nghiệp siêu nhỏ theo Nghị định `356/2025/NĐ-CP`, chịu nghĩa vụ Đánh giá tác động + rủi ro phạt tới 3 tỷ đồng / 5% doanh thu VN, vi phạm điều khoản chống bán lại của nhà cung cấp | Không xây | **Từ chối vĩnh viễn** (giữ `#4995` trong Icebox đóng) |

---

## Hướng 1: Ludy Cloud - Dịch vụ dữ liệu & theo dõi doanh nghiệp Việt Nam

### 1.1 Đánh giá các nguồn dữ liệu doanh nghiệp tại Việt Nam

| Nguồn | Giao thức & Xác thực | Dữ liệu trả về | Giá & Hạn mức công khai | Lưu đệm, phân phối lại & điều khoản | Đánh giá cho Ludy OSS & Cloud |
|---|---|---|---|---|---|
| **Casso Open Platform / IDKit** ([open.casso.vn](https://open.casso.vn), [vietqr.io/tra-cuu-mst](https://www.vietqr.io/tra-cuu-mst), [cas.so](https://cas.so)) | `GET https://openapi.casso.vn/idkit/v1/business/{taxCode}`; OAuth2 `client_credentials` (`POST .../oauth/token`, JWT 15 phút, 30 lượt lấy token/phút/IP). Quyền: `idkit:business:read` (MST 10 số, chi nhánh 10-3, mã ngành VSIC) và `idkit:household:read` (12 số). | MST, tên chính thức, địa chỉ, cơ quan thuế, trạng thái hoạt động, mã ngành VSIC, trường `source`; có tuyến riêng cho hộ kinh doanh. | Public Starter Key ghi **1.000 lượt** (cá nhân/hộ) và **5.000 lượt** (doanh nghiệp), không tự nạp lại hằng tháng. Cas SDK (`cas.so`) có gói `Free` thử nghiệm và gói `Vendor` TPP từ **`$100/tháng`**. Đơn giá thương mại cho SaaS nhiều khách hàng: **Chưa tìm thấy công khai**. | Trang chủ Open Platform ghi "Cache MST 24h". [Thỏa thuận Casso](https://casso.vn/thoa-thuan-su-dung-phan-mem/) (09/08/2021) viết cho sản phẩm khác, không nêu rõ quyền bán lại qua SaaS nhiều công ty hay nguồn dữ liệu gốc. | **Nguồn chính cho tự mang khóa (BYOK); Cloud phải chờ hợp đồng văn bản.** Đã nối trong `TC1` (`#4988`). Cần hỏi bằng văn bản về quyền phân phối SaaS, nguồn gốc dữ liệu và SLA trước khi Ludy Cloud bật mặc định hoặc bán gói. |
| **VietQR cũ** (`api.vietqr.io/v2/business/{taxCode}`) | `GET` không khóa. | Tên, tên quốc tế, tên viết tắt, địa chỉ. | Miễn phí dạng cũ. | `vietqr.io` thông báo ngừng các API cũ sau **31/12/2026** (dừng hẳn 01/01/2027; lưu ý `vietqr.io` của Casso khác với `vietqr.vn`). | **Không dùng.** Đã loại trong `crm.md` §10.1. |
| **Cổng thông tin quốc gia về đăng ký doanh nghiệp** ([dangkykinhdoanh.gov.vn](https://dangkykinhdoanh.gov.vn), [dichvuthongtin.dkkd.gov.vn](http://dichvuthongtin.dkkd.gov.vn)) | Cổng web công khai; API REST + OAuth 2.0 chỉ phục vụ kết nối chuyên ngành nhà nước (NDXP/LGSP/ESB). **Không có API tự mở cho SaaS.** | Thông tin ĐKDN, chi nhánh, hợp tác xã, hộ kinh doanh, người đại diện pháp luật, vốn điều lệ, ngành nghề, BCTC. | Biểu phí `dichvuthongtin.dkkd.gov.vn`: 20.000 đ/Giấy chứng nhận ĐKDN, 40.000 đ/hồ sơ hoặc BCTC, 150.000 đ/báo cáo tổng hợp, **4.500.000 đ/tháng** cho tài khoản tháng (>= 125 bản/tháng); gói dữ liệu lớn phải gửi văn bản yêu cầu riêng. | [Điều khoản sử dụng 2017](http://dangkykinhdoanh.gov.vn/vn/gioi-thieu/1763/dieu-khoan-su-sung.aspx) cấm kinh doanh thông tin ĐKDN nếu chưa được cơ quan cung cấp chấp thuận và cấm truy cập/cào trái phép. Nghị định `168/2025/NĐ-CP` (từ 01/07/2025) bắt buộc VNeID và liên thông đăng ký doanh nghiệp, thuế, hộ kinh doanh. | **Nguồn chính thống nếu muốn xin cấp phép thương mại, tuyệt đối không cào.** Phải ký hợp đồng cung cấp thông tin với Cục Quản lý đăng ký kinh doanh. |
| **Tra cứu người nộp thuế Tổng cục Thuế** (`tracuunnt.gdt.gov.vn`) | Trang web có ảnh CAPTCHA ("Mã xác nhận") cho mỗi lần tra. Không có API công khai. | Trạng thái thuế chính thức (`Đang hoạt động`, `Ngừng hoạt động`, `Bỏ địa chỉ kinh doanh` trạng thái `06`). | Miễn phí tra tay. | Ludy cấm tuyệt đối giải hoặc vượt CAPTCHA tự động (ADR-0036, ADR-0042, `AGENTS.md`). | **Không dùng để tự động hóa hay theo dõi ngầm.** Chỉ dẫn link cho người dùng tự kiểm tra khi cần. |
| **Nhà cung cấp KYB thương mại** (FiinGroup, Kalapa, FPT, VNPT, TConnect) | REST API / Datafeed B2B. | Dữ liệu ĐKDN, sở hữu hưởng lợi (UBO), tài chính, rủi ro tín dụng, xác minh hóa đơn. | **Chưa tìm thấy công khai** (báo giá B2B theo hợp đồng). | Theo hợp đồng thương mại song phương. | **Phương án dự phòng cho Ludy Cloud** nếu Casso không cấp quyền SaaS đa khách hàng hoặc cần thêm SLA/dữ liệu sâu. |
| **Trang tổng hợp web** (`masothue.com`, ...) | Chặn `403`, `robots.txt` cấm `/Ajax/*`. | Đăng lại dữ liệu thuế/ĐKDN. | Không áp dụng. | Rủi ro khóa IP, dữ liệu lệch và vi phạm quyền dữ liệu. | **Từ chối vĩnh viễn.** |

### 1.2 Tách bạch kiến trúc: Lõi mở AGPL và Tầng riêng Ludy Cloud

Theo [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md) và `AGENTS.md`, lệnh `docker compose up` của `DOS/Ludy` phải chạy độc lập 100%, không phụ thuộc dịch vụ của DOS và không chứa URL hay khóa bí mật của DOS trong mã nguồn mở:

1. **Trong lõi mở (`DOS/Ludy`):**
   - Giữ nguyên giao diện `TaxLookupProvider` (`packages/kernel/src/tax-lookup.ts`) với mặc định `off`.
   - Hỗ trợ tự mang khóa (`casso`), và khi cần nối Ludy Cloud thì bổ sung adapter trung tính kiểu `http` / `cloud` đọc địa chỉ từ biến môi trường triển khai (tương tự `AGENT_GATEWAY_URL` trong `#5681`), mặc định tắt khi biến môi trường trống.
   - Mọi cuộc gọi ra ngoài bắt buộc qua `guardedRequest` (HTTPS, 0 chuyển hướng, danh sách tên miền cố định), giới hạn tốc độ (`30/giờ`, `200/ngày` mỗi tổ chức), bộ đệm `ludy_kernel.tax_lookup_cache` chỉ lưu doanh nghiệp, chặn 12 số và không lưu hộ kinh doanh.
2. **Ngoài lõi mở (Tầng riêng Ludy Cloud):**
   - Nắm giữ hợp đồng thương mại và khóa tổng của đối tác (Casso thương mại / FiinGroup / Kalapa / Cục ĐKDN).
   - Bộ đệm dùng chung **chỉ áp dụng cho pháp nhân doanh nghiệp** (10 số / 10-3 chi nhánh; tuyệt đối không lưu dữ liệu hộ kinh doanh vào bộ đệm chung).
   - Đóng gói quyền lợi và hạn mức theo gói Ludy Cloud (giá VND cụ thể chỉ chốt sau khi có đơn giá đầu vào bằng văn bản từ nhà cung cấp).

### 1.3 Nghiệp vụ SME giá trị cao ngoài tra cứu một lần (`TC1`-`TC3`)

Nỗi đau lớn nhất mỗi tháng của SME Việt Nam không phải lúc gõ mới một liên hệ, mà là **tránh rủi ro hóa đơn điện tử không hợp pháp và bị xuất toán thuế**:

1. **Quy trình A: Kiểm tra trạng thái thuế & lệch địa chỉ trước khi gửi báo giá hoặc lập hóa đơn GTGT**
   - **Cơ sở quy định:** Theo **Nghị định `123/2020/NĐ-CP`** và **Nghị định `70/2025/NĐ-CP`**, doanh nghiệp bị cơ quan thuế thông báo `ngừng hoạt động` hoặc `bỏ địa chỉ kinh doanh` (trạng thái `06`) sẽ bị khóa xuất hóa đơn. Hóa đơn đầu vào phát sinh **sau** thông báo bỏ địa chỉ bị loại chi phí TNDN và không được khấu trừ GTGT đầu vào (kèm rủi ro truy thu, tiền chậm nộp và phạt); với hóa đơn đầu ra, ghi sai tên hoặc địa chỉ đăng ký mới buộc phải hủy hoặc điều chỉnh hóa đơn.
   - **Thiết kế (một đường ghi duy nhất, người duyệt):** Khi lập hoặc gửi `crm.quote` hay nháp hóa đơn `finance` cho tổ chức (MST 10 hoặc 13 số), và tùy chọn kiểm tra định kỳ chỉ cho đối tác đang có cơ hội mở hoặc hóa đơn chưa thu/định kỳ:
     - Nếu trạng thái thuế bất thường (`ngừng hoạt động`, `bỏ địa chỉ`, `giải thể`), hiện nhãn cảnh báo rõ ràng kèm thời điểm kiểm tra (`checked_at`); không tự ý lưu đè cột trạng thái chưa kiểm chứng vào `party`.
     - Nếu tên pháp lý hoặc địa chỉ đăng ký mới khác với `ludy_kernel.party`, hiện thẻ so sánh ("Thông tin đăng ký thuế mới khác với hồ sơ hiện tại") để người dùng bấm duyệt cập nhật qua `kernel.party.update` (giữ khóa phiên bản `version`). Hoạt động 100% không cần AI.
2. **Quy trình B: Tóm tắt ngành nghề & sản phẩm từ trang chủ công ty (mở rộng `PM2`)**
   - Tái sử dụng nguyên mẫu an toàn của `PM2` ([`apps/kernel/src/crm-meeting-research-ai.ts`](../../apps/kernel/src/crm-meeting-research-ai.ts)): chỉ đọc đúng 1 trang chủ công ty do nhân viên xác nhận (`guardedFetch`, HTTPS, 200 KB, 5 giây, không chuyển hướng, rào ADR-0018, không công cụ, đo dưới `crm.meeting_research`), ghép cùng mã ngành VSIC từ Hướng 1 để `Dy` soạn bản nháp mô tả ngành nghề/sản phẩm cho nhân viên duyệt lưu vào ghi chú CRM. Tắt AI vẫn hiện đầy đủ thông tin đăng ký định danh.

### 1.4 Ranh giới pháp lý: Doanh nghiệp (pháp nhân) và Hộ kinh doanh (`Hộ kinh doanh`)

Theo **Luật Bảo vệ dữ liệu cá nhân số `91/2025/QH15`** và **Nghị định `356/2025/NĐ-CP`** (cùng có hiệu lực từ `01/01/2026`, thay Nghị định `13/2023/NĐ-CP`):

1. **Pháp nhân doanh nghiệp (TNHH, Cổ phần, MST 10 / 10-3 số):** Điều 2 khoản 1 Luật `91/2025/QH15` quy định dữ liệu cá nhân là thông tin xác định hoặc giúp xác định **một con người cụ thể**. Tên công ty, MST doanh nghiệp, địa chỉ trụ sở và tình trạng hoạt động của pháp nhân không phải dữ liệu cá nhân. *Lưu ý chờ luật sư `#62`:* tên người đại diện theo pháp luật nếu có trong kết quả API là thông tin gắn cá nhân, nên tạm thời không lưu vào bộ đệm `tax_lookup_cache`.
2. **Hộ kinh doanh (mã 12 số):** Theo quy định thuế và Nghị định `168/2025/NĐ-CP`, hộ kinh doanh gắn trực tiếp với mã định danh/MST cá nhân 12 số và thường chứa họ tên chủ hộ (ví dụ `"Hộ kinh doanh Nguyễn Văn A"`), nên **là dữ liệu cá nhân**.
3. **Bẫy miễn trừ của Nghị định `356/2025/NĐ-CP`:** Dù hộ kinh doanh và doanh nghiệp siêu nhỏ được miễn một số thủ tục hành chính về hồ sơ đánh giá tác động/nhân sự bảo vệ dữ liệu, **quyền miễn trừ này mất hiệu lực ngay** nếu đơn vị kinh doanh dịch vụ xử lý dữ liệu cá nhân hoặc xử lý dữ liệu nhạy cảm/quy mô từ `100.000` chủ thể trở lên. Do đó, **Ludy Cloud tuyệt đối không được gom, lưu đệm chung hay bán dữ liệu hộ kinh doanh**.
4. **Rào kỹ thuật đã có sẵn trong `TC1`:** Chặn mọi mã 12 số trước khi gọi ra ngoài, và mọi kết quả nhận diện là hộ kinh doanh (`isHouseholdTaxLookupResult`) chỉ hiển thị tạm một lần rồi bỏ, không ghi vào `ludy_kernel.tax_lookup_cache`.

---

## Hướng 2: Ludy Engage - Trích xuất người liên hệ an toàn pháp lý & Tùy chọn BYOK

### 2.1 So sánh thị trường: Snov.io với Apollo.io, Clay, ZoomInfo, Cognism, Breeze Intelligence (Clearbit), Lusha

| Nền tảng | Giá công khai (2026) | API & Xác thực | Cơ chế tín dụng (Credit) & cộng dồn | Điều khoản bán lại & BYOK |
|---|---|---|---|---|
| **Snov.io** | Dùng thử `$0` (50 credit, không API); Starter `$39/tháng` (`$29,25/tháng` trả năm: 1.000 credit, 5.000 người nhận, 75 token làm giàu); Pro S `$99/tháng` tới Ultra `$738/tháng`. | OAuth2 (`POST /v1/oauth/access_token`, sống 1 giờ), `60 req/phút`; `POST /v1/get-profile-by-email`; tìm theo tên miền bất đồng bộ `v2/...` (`task_hash`). | 1 credit / email tìm hoặc xác minh được; **Enrichment token** tách riêng (hết hạn sau 90 ngày) cho số điện thoại. Credit cộng dồn khi gói tự gia hạn. | Cấm bán lại luồng dữ liệu thô hoặc dựng API môi giới dữ liệu cạnh tranh. |
| **Apollo.io** | Free `$0` (75 credit/tháng); Basic `~$49/ghế/tháng` trả năm (`~$65` trả tháng: 2.500 credit); Pro `~$79/ghế/tháng` trả năm (`~$99` tháng: 4.000 credit); Org tùy chỉnh `~$119+/ghế/tháng` (tối thiểu 3 ghế). | REST `api.apollo.io/api/v1` qua header `X-Api-Key` (`/people/match`, `/people/bulk_match` tối đa 10/lượt, `/organizations/enrich`). | Mở email = **1 credit**; số di động = **+8 credit** (tổng 9). **Không cộng dồn** sang tháng sau. | Cấm bán lại, môi giới dữ liệu, cào hàng loạt hoặc dùng chung 1 ghế cho nhiều khách hàng SaaS. Rất phổ biến trong mô hình BYOK khách tự trả tiền khóa của mình. |
| **Clay** (`clay.com`) | Free `$0` (500 Action, 100 Data Credit); Launch từ `$185/tháng` (`$167` năm: 15k Action, 2,5k Data Credit); Growth từ `$495/tháng` (`$446` năm: 40k Action, 6k Data Credit, mở **HTTP API + webhook**); Enterprise tùy chỉnh. | HTTP API và webhook bị khóa ở gói **Growth (`$495/tháng`)** trở lên. | **Hai đồng hồ:** **Action** (mỗi bước chạy 1 Action, không cộng dồn) + **Data Credit** (mua dữ liệu trên chợ, cộng dồn tối đa 2x). | Có **BYOK** (tránh phí Data Credit của Clay, **nhưng vẫn mất 1 Action** mỗi bước chạy). Giá mở API quá cao cho đa số SME Việt Nam. |
| **HubSpot Breeze Intelligence** (gộp Clearbit) | Bắt buộc có HubSpot CRM trả phí (`Starter` `~$20/ghế/tháng`; `Pro` `$800+/tháng`). Tặng HubSpot Credits (Starter `500/tháng`, Pro `3.000`, Enterprise `5.000`); mua thêm `$10 / 1.000 credit`. | Nằm bên trong hệ sinh thái HubSpot; Clearbit API độc lập trước đây đã gộp vào Breeze Intelligence. | Làm giàu CRM cơ bản đi kèm gói trả phí; Buyer Intent / Data Agent tốn ~10 credit/lượt. **Không cộng dồn.** | Không dùng được làm đầu nối BYOK cho CRM ngoài HubSpot như Ludy. |
| **Lusha** | Free `~40 credit/tháng`; Starter `~$37,45/tháng` năm (`~$49,90` tháng); Pro `~$52,45-$69,90/tháng` (2 ghế, mở **API + webhook**); Premium `~$299,95-$399,90+/tháng`. | REST API + MCP từ gói Pro; mã lỗi tách biệt `402 Insufficient Credits` và `429`. | Email = **1 credit**, điện thoại = **5 credit**, công ty = **1 credit** (không trừ nếu không khớp). Gói tháng Pro+ cộng dồn tối đa 2x. | Thuê bao không hoàn tiền; dùng nội bộ theo gói. |
| **ZoomInfo** | Chỉ hợp đồng năm, không có gói tự mua (`~$15.000-$18.000/năm` Pro 1-3 ghế; `$22k-$28k` Adv; `$35k-$45k+` Elite). | API chỉ mở ở hợp đồng doanh nghiệp lớn. | Hạn mức xuất dữ liệu theo năm. | Quá đắt và lệch hẳn phân khúc OPC/SME Việt Nam. |
| **Cognism** | Hợp đồng năm phân khúc trung-lớn (`~$10.000-$20.000+/năm` ước lượng thị trường; bảng giá công khai chi tiết **Chưa tìm thấy**). | API ở gói cao cấp. | Gói cố định tập trung số di động châu Âu/GDPR. | Ngoài phân khúc SME Việt Nam. |

### 2.2 Lõi an toàn pháp lý 100% của Ludy Engage: Trích xuất từ tương tác bên thứ nhất

Thay vì mua hay cào dữ liệu người lạ, Ludy Engage chỉ trích xuất đề xuất hồ sơ liên hệ **từ chính tin nhắn, email hoặc lịch hẹn mà khách hàng chủ động gửi tới doanh nghiệp**:

1. **Cơ sở pháp lý theo Luật `91/2025/QH15` & Nghị định `356/2025/NĐ-CP`:**
   - Khi khách hàng gửi email đến hộp thư tiếp nhận (`apps/kernel/src/inbound.ts`), đặt lịch hẹn/mời họp (`modules/crm/src/bookings.ts`), hoặc nhắn tin vào Hộp thư hợp nhất (`ludy_kernel.conversation`), chính chủ thể dữ liệu đã chủ động cung cấp chữ ký/thông tin liên hệ trực tiếp cho doanh nghiệp để trao đổi hoặc thực hiện giao kết hợp đồng (ngữ cảnh Điều 19 và Điều 16 Luật `91/2025/QH15`; ranh giới cụ thể cần luật sư `#62` rà soát).
   - **Không cào dữ liệu lạnh, không gắn pixel theo dõi email, không chuyển dữ liệu ra ngoài khi tắt AI.**
2. **Kiến trúc hai tầng (chạy được khi tắt AI + rào dữ liệu ADR-0018):**
   - **Tầng 1 (Tất định, không AI):** Tách `email`, `phone` (theo chuẩn `PHONE_PATTERN` trong `packages/kernel/src/parties.ts`), tên miền website công ty (loại các tên miền mail miễn phí như `PM2`), và so sánh với hồ sơ `ludy_kernel.party` hiện có.
   - **Tầng 2 (Tùy chọn `Dy` qua `AiMeter`):** Khi bật AI và nhân viên bấm nút trích xuất (hoặc sinh đề xuất trong hạn mức), chỉ lấy đoạn cuối ngắn của thư đến (ví dụ 1.500 ký tự cuối đã bỏ HTML), rào theo ADR-0018 (`tools: []`) để tách `chức danh`, `tên công ty`, `số điện thoại`, `website`, `liên kết mạng xã hội`. Bộ kiểm tra sau đó đối chiếu từng số điện thoại/link/tên công ty: nếu không xuất hiện nguyên văn trong thư đến thì **hủy cả đề xuất**, chống AI bịa.
3. **Con người duyệt 1 chạm (Không bao giờ tự ghi đè):**
   - Kết quả chỉ nằm ở dạng đề xuất ("Cập nhật hồ sơ từ chữ ký") hoặc dùng cơ chế `ENGAGE_PROPOSALS` bọc `kernel.party.update` / `kernel.party.create`, kiểm tra `version` và không ghi đè trường đã có chữ.
   - Nếu sau này thêm cột `job_title`, `website`, `social_links` vào `party`, bắt buộc khai báo trong `PERSONAL_DATA_COLUMNS` (`packages/kernel/src/personal-data.ts`) và [`docs/legal/pdpl/processing-record.md`](../legal/pdpl/processing-record.md) để `kernel.personal_data.find` và `erase` xóa sạch khi có yêu cầu.

### 2.3 Đầu nối BYOK tùy chọn (Apollo / Snov.io / Clay) cho SME xuất khẩu B2B

1. **Thiết kế kỹ thuật:** Cổng `PeopleEnrichmentProvider` mặc định `off`; khách hàng bán B2B quốc tế tự nhập khóa trả phí của mình (mã hóa AES-256-GCM trong `vault.ts`, chỉ mở ở worker/backend qua `guardedRequest` tới tên miền cố định `api.apollo.io`, `api.snov.io`, hoặc webhook Clay HTTPS công khai đã chặn IP nội bộ). Chỉ bấm thủ công cho từng liên hệ hoặc lô nhỏ (10-25 người), trả về đề xuất chờ duyệt, **không tự động gửi chuỗi email hàng loạt**.
2. **Ranh giới thanh toán & chuyển dữ liệu xuyên biên giới:**
   - **Thanh toán:** 100% giữa khách hàng với Apollo/Snov.io/Clay. Ludy không bán lại credit nên không vi phạm điều khoản chống bán lại của nhà cung cấp.
   - **Chuyển dữ liệu ra nước ngoài:** Tổ chức khách hàng là Bên kiểm soát dữ liệu chỉ thị cho Ludy gửi thông tin sang máy chủ Mỹ/nước ngoài của Apollo/Snov.io/Clay. Theo Luật `91/2025/QH15` và Nghị định `356/2025/NĐ-CP`, việc này kích hoạt nghĩa vụ **Đánh giá tác động chuyển dữ liệu cá nhân ra nước ngoài** (mức phạt vi phạm chuyển dữ liệu xuyên biên giới có thể tới **5% doanh thu năm trước tại Việt Nam**). Màn hình bật BYOK bắt buộc hiện thông báo tiếng Việt rõ ràng để chủ sở hữu tự xác nhận trước khi bật.

### 2.4 Vì sao từ chối xây chợ bán dữ liệu cá nhân Việt Nam thu thập lại

- **Rủi ro pháp lý rất lớn:** Kinh doanh/bán dữ liệu cá nhân làm mất miễn trừ của doanh nghiệp nhỏ/hộ kinh doanh theo Nghị định `356/2025/NĐ-CP`, kéo theo nghĩa vụ DPIA đầy đủ, chứng minh đồng ý từng chủ thể (Điều 16, 19) và mức phạt hành chính báo chí nêu tới 3 tỷ đồng (tới 5% doanh thu VN với chuyển dữ liệu xuyên biên giới).
- **Vi phạm điều khoản đối tác:** Apollo, Snov.io, Lusha và `dangkykinhdoanh.gov.vn` đều cấm bán lại dữ liệu thô hoặc dựng dịch vụ môi giới dữ liệu.
- **Sai nhu cầu SME Việt Nam ([scope.md](../product/scope.md)):** SME cần kiểm tra MST để xuất hóa đơn đúng và tự điền thông tin khách vừa nhắn tới, không cần chợ cào dữ liệu để spam lạnh.

---

## Đề xuất lộ trình & Các việc người cần quyết/làm

### Lộ trình đề xuất theo giai đoạn

1. **Giai đoạn 1 (Khuyến nghị làm ngay, lõi mở OSS, không vướng đối tác ngoài): Ludy Engage - Trích xuất hồ sơ từ email, lịch hẹn & chat bên thứ nhất.**
   - Giúp mọi SME Việt Nam giảm nhập tay CRM hằng ngày, 100% an toàn dữ liệu cá nhân, tận dụng sẵn hạ tầng `PM1`/`PM2` và `ENGAGE_PROPOSALS`.
2. **Giai đoạn 2 (Mũi nhọn thương mại Ludy Cloud, chờ hợp đồng dữ liệu & luật sư `#62`): Ludy Cloud - Dữ liệu doanh nghiệp VN & Cảnh báo trước báo giá / xuất hóa đơn.**
   - Mở rộng `TC1`-`TC3` (`#4988`-`#4990`) bằng kiểm tra trạng thái thuế & lệch địa chỉ trước khi xuất báo giá/hóa đơn GTGT (phòng sai sót theo Nghị định `70/2025/NĐ-CP` & `123/2020/NĐ-CP`) và tóm tắt sản phẩm từ trang chủ (`PM2`).
   - Giữ cổng `TaxLookupProvider` (mặc định `off` + BYOK) trong mã nguồn mở; phần cung cấp dịch vụ có sẵn + bộ đệm chỉ dành cho pháp nhân nằm ở tầng riêng Ludy Cloud sau khi có hợp đồng thương mại.
3. **Giai đoạn 3 (Làm sau nếu SME xuất khẩu B2B yêu cầu): Đầu nối BYOK tùy chọn (`Snov.io` / `Apollo.io` / `Clay`).**
4. **Không làm:** Chợ bán dữ liệu cá nhân Việt Nam thu thập lại (`#4995` giữ nguyên trong Icebox).

### Các điểm nghẽn bắt buộc người làm (Không tự động hóa được)

1. **Luật sư rà soát (`#62`):** Xác nhận dưới Luật `91/2025/QH15` và Nghị định `356/2025/NĐ-CP`: (a) loại bỏ tên người đại diện khỏi bộ đệm doanh nghiệp đã đủ an toàn chưa; (b) hiển thị tạm không lưu đệm cho `Hộ kinh doanh`; (c) cơ sở pháp lý (Điều 16 / Điều 19) cho trích xuất chữ ký email/chat đến; (d) câu chữ thông báo chuyển dữ liệu xuyên biên giới khi bật BYOK.
2. **Hỏi Casso bằng văn bản (`#4988`):** Xác nhận quyền phân phối đa khách hàng (SaaS) cho `IDKit`, đơn giá thương mại sau ngưỡng 5.000 lượt dùng thử, nguồn dữ liệu gốc và khả năng tắt hẳn `idkit:household:read`. Trước khi có văn bản, tài liệu tự cài đặt vẫn khuyến nghị tắt `casso`.
3. **Hỏi báo giá dự phòng (nếu cần cho Ludy Cloud):** Liên hệ thương mại FiinGroup / Kalapa / VNPT hoặc xin cấp phép từ `dichvuthongtin.dkkd.gov.vn` nếu Casso không cấp quyền SaaS đa khách hàng hoặc SLA phù hợp.
4. **Chủ sở hữu (JOY) chốt thứ tự ưu tiên:** Cho phép Engage PO mở issue triển khai **Giai đoạn 1 (Trích xuất bên thứ nhất)** trước trong lúc song song xử lý 3 việc pháp lý/thương mại cho **Giai đoạn 2 (Ludy Cloud)**.
