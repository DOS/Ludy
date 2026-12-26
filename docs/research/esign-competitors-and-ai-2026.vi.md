<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Đối sánh Ludy eSign với Top 4 Việt Nam & Top 7 Global (2026-12-26, v38)

Trạng thái: tài liệu đối sánh năng lực và **phân tích trung thực những điểm còn thiếu** cập nhật `2026-12-26` (Epic [#3318](https://github.com/DOS/Ludy/issues/3318), Kế hoạch [#3319](https://github.com/DOS/Ludy/issues/3319), Issue [#13138](https://github.com/DOS/Ludy/issues/13138); bản tiếng Anh: [esign-competitors-and-ai-2026.md](esign-competitors-and-ai-2026.md); pháp lý VN: [esign-vietnam-legal-2026.md](esign-vietnam-legal-2026.md); lộ trình ưu tiên IAM Wave 52-55: [esign.vi.md](../plan/esign.vi.md#lộ-trình-ưu-tiên-wave-52-55-quản-trị-thỏa-thuận-thông-minh-sau-wave-51)). Thay thế bản `v37` (PR [#13079](https://github.com/DOS/Ludy/pull/13079), `d2c2fcf945`), `v36` (PR [#13024](https://github.com/DOS/Ludy/pull/13024), `ddb37ba112`), `v35` (PR [#12971](https://github.com/DOS/Ludy/pull/12971), `3474c41c57`), `v34` (PR [#12925](https://github.com/DOS/Ludy/pull/12925), `78861565fc`) và `v33` (PR [#12885](https://github.com/DOS/Ludy/pull/12885), `e87429a3a7`), giữ nguyên định dạng 2 bảng đối sánh gọn rõ giữa **Top 4 Việt Nam** và **Top 7 Global** đồng thời ghi nhận Batch 100 (`v0.3.100`, `020dfb5a12`) LIVE trên Production (Wave 51, 52, 53 đủ 6/6 và Wave 54A/54B/54D/54E/54F), Wave 54 hoàn thành 6/6 trên `dev` (54C `#13041` chờ Batch 101), và Wave 55 đã khởi động (55A `#13134` và 55B `#13135` đã merge `dev`, `ready-for-prod`).

---

## 1. Vị thế thực tế của Ludy eSign (`2026-12-26`)

- **Đang chạy thật 100% LIVE trên Production (`v0.3.100` / Batch 100, `api.ludy.vn/version` `020dfb5a12`, SHA đầy đủ `020dfb5a129457c54905eb6a1128faf2ded297a4`, `/readyz` `ready: true`, `migrationsMissing: []`, `ludy.vn/esign` HTTP 200):** trọn bộ **Wave 1 đến Wave 50 (Slices `1-173`, gồm `#12779`-`#12783`, `#12809`-`#12814`, `#12858`-`#12863` và bảng đối sánh `v33` PR [#12885](https://github.com/DOS/Ludy/pull/12885))** cùng **trọn bộ Wave 51-53 và Wave 54A/54B/54D/54E/54F** liệt kê bên dưới. Các hạng mục Wave 51 đã LIVE từ Batch 99 (`v0.3.99`, `6d7eadac45`):
  - [#12913](https://github.com/DOS/Ludy/issues/12913) (PR [#12925](https://github.com/DOS/Ludy/pull/12925), `78861565fc`): Đồng bộ tài liệu Wave 50 `v34`
  - [#12915](https://github.com/DOS/Ludy/issues/12915) (PR [#12931](https://github.com/DOS/Ludy/pull/12931), `938d9d03cc`): Wave 51B Tự động lưu ô nhập trong phiên ký & thanh tiếp tục phiên an toàn
  - [#12918](https://github.com/DOS/Ludy/issues/12918) (PR [#12933](https://github.com/DOS/Ludy/pull/12933), `b8cd7dc478`): Wave 51E Bộ kiểm thử hồi quy liên tính năng Wave 50 & Hoàn thiện di động `375px`
  Đi kèm `49` bảng `ludy_sign.*` và `28` tính năng AI `Vy` có đồng hồ chi phí (tắt AI vẫn chạy 100%).
- **LIVE trên Production từ Batch 100 (`020dfb5a12`) - Hoàn tất Wave 51 (6/6):**
  - [#12914](https://github.com/DOS/Ludy/issues/12914) (PR [#12934](https://github.com/DOS/Ludy/pull/12934), `de95624a85`): Wave 51A Xem trước gói kế toán theo quý & tờ mục lục A4 in được
  - [#12916](https://github.com/DOS/Ludy/issues/12916) (PR [#12929](https://github.com/DOS/Ludy/pull/12929), `d8bb9766d9`): Wave 51C Thống kê lượt dùng kho mẫu & dải cảnh báo mẫu cũ
  - [#12917](https://github.com/DOS/Ludy/issues/12917) (PR [#12937](https://github.com/DOS/Ludy/pull/12937), `dbda33749f`): Wave 51D Ngăn kéo lịch sử đối tác theo hồ sơ
  - PR [#12936](https://github.com/DOS/Ludy/pull/12936) (`dc202a6273`, Refs `#3318`): Lộ trình ưu tiên Quản trị thỏa thuận thông minh (IAM) Wave 52-55
- **LIVE trên Production từ Batch 100 (`020dfb5a12`) - Hoàn thành Wave 52 Trụ cột 1 (6/6):**
  - [#12960](https://github.com/DOS/Ludy/issues/12960) (PR [#12975](https://github.com/DOS/Ludy/pull/12975), `d1c78658a1`): Wave 52A MST đối tác có cấu trúc trên nghĩa vụ & Xác nhận hàng loạt nguyên tử
  - [#12961](https://github.com/DOS/Ludy/issues/12961) (PR [#13000](https://github.com/DOS/Ludy/pull/13000), `0bd3818826`): Wave 52B Bảng duyệt hàng loạt 1 màn hình & Thanh chờ duyệt trên Radar gia hạn
  - [#12962](https://github.com/DOS/Ludy/issues/12962) (PR [#12973](https://github.com/DOS/Ludy/pull/12973), `e3867070e0`): Wave 52C Đọc bản scan dấu đỏ Vision (`<= 3` PNG) & Ghép ảnh chụp thành PDF A4
  - [#12963](https://github.com/DOS/Ludy/issues/12963) (PR [#12972](https://github.com/DOS/Ludy/pull/12972), `148edef285`): Wave 52D Nhập nhiều tệp từ Google Drive vào Kho lưu hàng loạt
  - [#12964](https://github.com/DOS/Ludy/issues/12964) (PR [#12971](https://github.com/DOS/Ludy/pull/12971), `3474c41c57`): Wave 52E Đồng bộ tài liệu `v35`
  - [#12965](https://github.com/DOS/Ludy/issues/12965) (PR [#12974](https://github.com/DOS/Ludy/pull/12974), `fc5d6e679c`): Wave 52F Bộ kiểm thử hồi quy liên tính năng Wave 51 & Hoàn thiện di động `375px`
- **LIVE trên Production từ Batch 100 (`020dfb5a12`) - Hoàn thành Wave 53 Trụ cột 2 + 5A (6/6):**
  - [#12993](https://github.com/DOS/Ludy/issues/12993) (PR [#13015](https://github.com/DOS/Ludy/pull/13015), `6922d454a6`): Wave 53A Chế độ điền biểu mẫu trước trên di động `375px` tự sinh cho `/-/sign#<token>`
  - [#12994](https://github.com/DOS/Ludy/issues/12994) (PR [#13013](https://github.com/DOS/Ludy/pull/13013), `5666b77759`): Wave 53B Phân nhóm Web Form SME Việt Nam, mẫu sẵn CCCD/ngân hàng & bật/tắt điều kiện
  - [#12995](https://github.com/DOS/Ludy/issues/12995) (PR [#13018](https://github.com/DOS/Ludy/pull/13018), `6760d95221`): Wave 53C Mẫu khởi đầu không cần Word tự giãn dòng PDF A4
  - [#12996](https://github.com/DOS/Ludy/issues/12996) (PR [#13014](https://github.com/DOS/Ludy/pull/13014), `2fa01fda45`): Wave 53D Tự điền MST Việt Nam 1 chạm & lá chắn trạng thái thuế
  - [#12997](https://github.com/DOS/Ludy/issues/12997) (PR [#13024](https://github.com/DOS/Ludy/pull/13024), `ddb37ba112`): Wave 53E Đồng bộ tài liệu `v36`
  - [#12998](https://github.com/DOS/Ludy/issues/12998) (PR [#13030](https://github.com/DOS/Ludy/pull/13030), `9bfc44d7f3`): Wave 53F Bộ kiểm thử hồi quy liên tính năng Wave 52 Trụ cột 1 & Hoàn thiện di động `375px`
- **LIVE trên Production từ Batch 100 (`020dfb5a12`) - Wave 54 Trụ cột 4 (5/6):**
  - [#13039](https://github.com/DOS/Ludy/issues/13039) (PR [#13069](https://github.com/DOS/Ludy/pull/13069), `1436080432`): Wave 54A Sổ trạng thái sau ký bền vững & lệnh bàn giao không tạo trùng
  - [#13040](https://github.com/DOS/Ludy/issues/13040) (PR [#13102](https://github.com/DOS/Ludy/pull/13102), `f78f863478`): Wave 54B Bàn giao Chi phí đầu vào (`AP`) & khấu trừ `10%` thuế TNCN cộng tác viên (ngưỡng theo từng lần chi trả của Nghị định `253/2026/NĐ-CP` đang rà soát ở [#13153](https://github.com/DOS/Ludy/issues/13153))
  - [#13042](https://github.com/DOS/Ludy/issues/13042) (PR [#13059](https://github.com/DOS/Ludy/pull/13059), `382e9e36ad`): Wave 54D Thẻ đồng bộ ngày thử việc & hết hạn an toàn bảo mật cho `hr_contract` sau ký (`0` gọi AI)
  - [#13043](https://github.com/DOS/Ludy/issues/13043) (PR [#13079](https://github.com/DOS/Ludy/pull/13079), `d2c2fcf945`): Wave 54E Đồng bộ tài liệu `v37`
  - [#13044](https://github.com/DOS/Ludy/issues/13044) (PR [#13080](https://github.com/DOS/Ludy/pull/13080), `cc99a40a2d`): Wave 54F Bộ kiểm thử hồi quy Wave 53 & di động `375px`
- **Đã merge vào `dev` (`ready-for-prod`, chờ Batch 101) - Wave 54C (hoàn thành Wave 54 6/6) & khởi động Wave 55:**
  - [#13041](https://github.com/DOS/Ludy/issues/13041) (PR [#13106](https://github.com/DOS/Ludy/pull/13106), `038b31400e`): Wave 54C Bộ lọc `"Chờ bàn giao sau ký (N)"`, bộ đếm trên `Hôm nay` của `Vy` & ngăn duyệt 1 chạm
  - [#13134](https://github.com/DOS/Ludy/issues/13134) (PR [#13164](https://github.com/DOS/Ludy/pull/13164), `0dc290a659`): Wave 55A Bảng kiểm tra "Bộ chứng từ thuế 4 món" (`X/4`)
  - [#13135](https://github.com/DOS/Ludy/issues/13135) (PR [#13155](https://github.com/DOS/Ludy/pull/13155), `4c31c3464b`): Wave 55B Tiền cọc tính lại trực tiếp theo bảng giá
  - Tiếp theo: Wave 55C [#13136](https://github.com/DOS/Ludy/issues/13136) (đang rà soát) và Wave 55D [#13137](https://github.com/DOS/Ludy/issues/13137) (bộ kiểm thử tích hợp)
- **Mô hình ký 2 lớp cho nhân viên và doanh nghiệp SME:**
  1. **Lớp mặc định miễn phí (`0 đ`/ghế):** mỗi thành viên Ludy có sẵn chữ ký cá nhân Ludy eSign (chữ ký tay/ảnh, ký nháy 1 chạm, chức danh, phòng ban), niêm phong PDF bằng `SHA-256` + dấu thời gian + chứng thư kiểm toán đầy đủ (giá trị tương đương DocuSign/Documenso).
  2. **Lớp tùy chọn gắn chữ ký số công cộng VN (CA):** hỗ trợ cả CA tổ chức (`Slice 2c`) và CA cá nhân riêng từng thành viên (`Wave 43-CA`, `#12483`, `ludy_sign.member_ca_connection`), hiện đang chạy chế độ Sandbox LIVE và sẵn sàng bật thật khi hoàn tất hợp đồng đối tác CA và rà soát pháp lý ([#62](https://github.com/DOS/Ludy/issues/62)).

---

## 2. Bảng 1: So sánh Ludy eSign với Top 4 Việt Nam (`2026-12-26`)

Quy ước: **Có** = đã chạy thật (LIVE) hoặc đã merge vào `dev` (`ready-for-prod`) / đối thủ hỗ trợ sẵn; **Một phần** = chạy ở chế độ Sandbox, gói trả phí cao, hoặc chờ cổng đối tác `#62`; **Không** = chưa có hoặc chủ động giữ ở Icebox ([scope.md](../product/scope.md)).

| Hạng mục so sánh | Ludy eSign (Batch 100 LIVE + Wave 54C, 55A-B `dev`) | MISA AMIS WeSign | FPT.eContract | VNPT eContract | Viettel vContract |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Giá tham khảo (`2026`)** | **`0 đ`/ghế (`AGPL-3.0`)** | `~1-12,5M đ/năm` (gói `300-5.000` HĐ; kèm CA `~4,8-5M` năm đầu) | **Lite `0 đ`** (cơ bản) / Pro báo giá DN | Gói năm / báo giá DN (kèm VNPT-CA) | `~594k` (`100` HĐ) đến `21,6M đ` (`5.000` HĐ/năm) |
| **2. Chữ ký điện tử cá nhân miễn phí chuẩn quốc tế (không cần mua CA)** | **Có** (niêm phong `SHA-256`, chức danh/phòng ban, ký nháy) | **Một phần** (thiên về gói ký số CA) | **Có** (bản Lite) | **Một phần** | **Một phần** |
| **3. Chữ ký số công cộng CA cho công ty (`20/2023/QH15`)** | **Một phần** (Sandbox LIVE; bật CA thật chờ hợp đồng đối tác `#62`) | **Có** (`MISA eSign`) | **Có** (`FPT.CA`) | **Có** (`VNPT SmartCA`) | **Có** (`Viettel MySign`) |
| **4. Chữ ký số công cộng CA cá nhân cho từng nhân viên** | **Một phần** (khung `member_ca_connection` LIVE Sandbox; bật thật chờ `#62`) | **Có** (`MISA eSign` cá nhân) | **Có** | **Có** (`SmartCA` cá nhân) | **Có** (`MySign` cá nhân) |
| **5. HĐLĐ điện tử Nghị định `337/2025` (`VNeID` C06 + nộp Bộ Nội vụ 24h)** | **Một phần** (đã có cảnh báo rõ trên `hr_contract`; nộp 24h chờ `#62`) | **Có** | **Có** | **Có** | **Có** |
| **6. Gửi qua Zalo/SMS & Ký di động `375px` không cần cài app** | **Có** (link `#fragment` 0 CAPTCHA, phóng chữ `125%`, tùy chọn BYO Zalo ZNS/SMS) | **Có** (ZNS/SMS + app) | **Có** (SMS + app) | **Có** (SMS + app) | **Có** (SMS + app) |
| **7. Thu tiền / Đặt cọc ngay lúc ký (VietQR + tự khớp thanh toán)** | **Có** (VietQR 36 NH + Tingee Dynamic QR/VA tự khớp + trả góp) | **Không** | **Không** | **Không** | **Không** |
| **8. Ký nháy 1 chạm, Con dấu đỏ, Camera/QR CCCD & Đóng dấu chìm mục đích** | **Có** (`Ký nháy` 1 chạm, con dấu đỏ, đọc QR CCCD + `Vy` Vision + watermark) | **Có** (kèm eKYC khuôn mặt) | **Có** (kèm eKYC) | **Có** (kèm eKYC) | **Có** (kèm eKYC viễn thông) |
| **9. Trợ lý AI tích hợp có đồng hồ chi phí & Tắt AI vẫn chạy `100%`** | **Có** (`28` tính năng `Vy`, tắt AI chạy 100%) | **Một phần** (AI AVA gói trả phí) | **Một phần** | **Không** | **Không** |
| **10. Nối sẵn toàn bộ Business OS (CRM, Báo giá, HR, Họp, Dự án -> Kế toán)** | **Có** (1 hệ thống liền mạch, không cần mua thêm app) | **Có** (hệ sinh thái MISA AMIS trả phí từng app) | **Một phần** (tích hợp ERP dự án) | **Một phần** (hệ sinh thái VNPT) | **Một phần** (kết nối SInvoice/ERP) |
| **11. Gửi lô, Bộ hồ sơ nhận việc, Quy chế toàn công ty & Chuỗi gia hạn/phụ lục** | **Có** (gửi lô CSV, onboarding packet, lịch gia hạn 30/60/90 ngày, 1 chạm phụ lục) | **Có** | **Có** | **Một phần** | **Một phần** |
| **12. Sổ hợp đồng kế toán, Tờ bìa lưu giấy A4, Xuất kiểm toán & Tìm theo MST** | **Có** (bìa A4 QR, sổ HĐ CSV/in, lọc kiểm toán, tìm không dấu + MST 10/13 số) | **Một phần** | **Một phần** | **Một phần** | **Một phần** |
| **13. Mã nguồn mở tự cài (`docker compose up`, không khóa nhà cung cấp)** | **Có** (`AGPL-3.0`) | **Không** | **Không** | **Không** | **Không** |
| **14. Neo mã băm mở (`ADR-0069`) / Blockchain minh bạch** | **Có** (Merkle anchor mở LIVE; DOS Chain ở Ludy Cloud) | **Không** | **Không** | **Có** (gói Blockchain riêng) | **Không** |
| **15. Cài USB Token máy tính & App iOS/Android riêng** | **Không** (chủ động bỏ để chạy 100% web, 0 cài đặt) | **Có** | **Có** | **Có** | **Có** |

---

## 3. Bảng 2: So sánh Ludy eSign với Top 7 Global (`2026-12-26`)

| Hạng mục so sánh | Ludy eSign | DocuSign (`+ IAM/Iris`) | PandaDoc | SignNow | Adobe Acrobat Sign | Dropbox Sign | eSign.com | Documenso / DocuSeal |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Giá tham khảo (`2026`)** | **`0 đ`/ghế (`AGPL-3.0`)** | `$10-$40+/u/tháng` (IAM `$45-$80+`) | Free / `$19-$49/u/tháng` | `$8-$30/u/tháng` | `$17-$30+/u/tháng` | Free / `$15-$25+/u/tháng` | Free / `$29,99/tháng` | Free CE / `$20-$250/tháng` |
| **2. Tự cài `docker compose up` (`0 đ`/ghế, không khóa tính năng tổ chức)** | **Có** | **Không** | **Không** | **Không** | **Không** | **Không** | **Không** | **Có** (Documenso CE; DocuSeal Pro trả phí) |
| **3. Studio 3 khung (`Snapping`, Undo, Căn lề, Phím mũi tên, Nhân bản & Chép sang trang)** | **Có** | **Có** | **Có** | **Có** | **Có** | **Một phần** | **Có** (`Snapping`) | **Một phần** |
| **4. Ô liên hệ tự điền, Người gửi tự điền (`Fill Out Now`) & Kiểm tra MST/CCCD/SĐT** | **Có** (tối ưu chuẩn VN) | **Có** | **Có** | **Có** | **Có** | **Một phần** | **Có** | **Một phần** |
| **5. Bảng giá tương tác (gói tùy chọn, chiết khấu) & Thu tiền lúc ký** | **Có** (VietQR + Tingee + trả góp) | **Có** (Business Pro, Stripe) | **Có** (mạnh nhất về Proposal web) | **Có** (Premium) | **Một phần** | **Không** | **Một phần** | **Có** (DocuSeal Stripe) |
| **6. Gửi lô CSV/XLSX, Thư viện mẫu, Xem nhanh biến & Nhắc ký hàng loạt** | **Có** (`15` mẫu SME VN sẵn có) | **Có** (Business Pro) | **Có** (Business) | **Có** (Premium) | **Có** (Pro) | **Có** (Standard) | **Một phần** | **Một phần** |
| **7. Vòng đời hợp đồng (Đề nghị sửa trước khi ký, Redline, Phụ lục, Lịch gia hạn 30/60/90 ngày)** | **Có** | **Có** (gói IAM đắt) | **Có** | **Không** | **Một phần** | **Không** | **Không** | **Không** |
| **8. AI tích hợp có đồng hồ chi phí & Tắt AI vẫn chạy `100%`** | **Có** (`28` tính năng `Vy`) | **Có** (Iris AI, SaaS) | **Một phần** | **Một phần** | **Có** (Acrobat Studio AI) | **Không** | **Không** | **Một phần** |
| **9. Nền tảng lập trình (SDK nhúng `iframe`, REST API `sign:send`, Webhook HMAC, MCP)** | **Có** (`@ludy/sign` + MCP) | **Có** (gói API riêng) | **Có** (gói API riêng) | **Có** (gói API riêng) | **Có** (Enterprise) | **Có** (API từ `$75+/tháng`) | **Không** | **Có** (mạnh về Embed SDK) |
| **10. Nhập tài liệu từ đám mây (Google Drive / OneDrive / Dropbox)** | **Một phần** (Google Drive `drive.file` LIVE; chưa có OneDrive/Dropbox) | **Có** (Drive/OneDrive/Box) | **Có** | **Có** (Drive/OneDrive) | **Có** (Microsoft/Box/Drive) | **Có** (Dropbox/Drive) | **Có** (Drive/Dropbox/OneDrive) | **Không** |
| **11. Xử lý trang PDF (Xoay/Xóa/Đổi thứ tự) & Gộp ảnh chụp thành PDF** | **Có** (gộp `1-20` ảnh A4) | **Một phần** | **Một phần** | **Có** | **Có** (mạnh nhất PDF) | **Không** | **Có** | **Không** |
| **12. Trải nghiệm ký trên điện thoại (`375px` + Phóng chữ `125%` vs App riêng)** | **Có** (web 0 cài app, tối ưu 375px) | **Có** (web + app) | **Có** (web + app) | **Có** (web + app + Kiosk) | **Có** (web + app) | **Có** (web + app) | **Có** (web) | **Có** (web) |
| **13. Dấu tích xanh Adobe AATL mặc định** | **Một phần** (`$0` tự ký mặc định; hỗ trợ BYO `PKCS#12`/CSC AATL) | **Có** (mặc định) | **Có** (mặc định) | **Có** (mặc định) | **Có** (mặc định) | **Có** (mặc định) | **Có** (mặc định) | **Một phần** (tự mang cert) |
| **14. Neo mã băm mở (`ADR-0069`) / Sẵn sàng Blockchain** | **Có** (DOS Chain ở Ludy Cloud) | **Không** | **Không** | **Không** | **Không** | **Không** | **Không** | **Không** |
| **15. Công chứng trực tuyến Mỹ (`RON Notary`) & Luồng tập đoàn (`Maestro`/CPQ)** | **Không** (chủ động để Icebox) | **Có** | **Có** (CPQ) | **Không** | **Một phần** | **Không** | **Không** | **Không** |

---

## 4. Đánh giá thẳng thắn: Ludy eSign thắng ở đâu và còn thiếu gì thật sự?

### 4.1 6 điểm Ludy eSign đang vượt cả Top VN lẫn Top Global cho SME Việt Nam
1. **Chi phí `0 đ`/ghế, mã nguồn mở `AGPL-3.0`:** ngang tầm DocuSign Business Pro / PandaDoc Business (`$40-$49/user/tháng`) nhưng tự cài `docker compose up` không tốn tiền bản quyền.
2. **Thu cọc VietQR 36 ngân hàng + Tingee tự động khớp trạng thái thanh toán ngay lúc ký:** các đối thủ VN chưa có, còn nhóm Global chỉ hỗ trợ Stripe/thẻ quốc tế.
3. **28 tính năng AI `Vy` có đồng hồ kiểm soát chi phí + tắt AI vẫn chạy `100%`:** từ rà soát Playbook 6 chuẩn SME VN, đọc CCCD Vision, tóm tắt điều khoản đến Q&A kho hợp đồng.
4. **Liên thông tự nhiên toàn bộ Business OS:** từ Báo giá CRM, Hợp đồng nhân sự HR, Biên bản họp, Biên bản nghiệm thu Dự án đẩy thẳng sang Kế toán, không phải mua lẻ 4-5 phần mềm.
5. **Tối ưu thực chiến cho SME & kế toán Việt Nam:** ký qua link Zalo không CAPTCHA, phóng chữ `125%` trên điện thoại `375px`, kiểm tra MST 10/13 số, tờ bìa lưu giấy A4, sổ hợp đồng kế toán, tìm kiếm tiếng Việt không dấu.
6. **Kiến trúc Neo mã băm mở (`ADR-0069`) sẵn sàng nối DOS Chain:** kiểm chứng tính toàn vẹn độc lập theo chuẩn Web2 trong suốt.

### 4.2 4 khoảng trống thật sự còn mở (chờ đối tác / pháp lý / nâng cấp có chủ đích)
1. **Bật Chữ ký số công cộng VN thật (`VNPT SmartCA`, `Viettel MySign`, `MISA eSign`, `FPT.CA`):** phần mềm khung CA tổ chức (`Slice 2c`) và CA cá nhân từng nhân viên (`Wave 43-CA`, `#12483`) đã chạy Sandbox LIVE; cần ký kết nối API đối tác chính thức và rà soát pháp lý ([#62](https://github.com/DOS/Ludy/issues/62)) để bật chế độ chạy thật.
2. **Nộp tự động HĐLĐ điện tử lên Bộ Nội vụ trong 24h (`Nghị định 337/2025/ND-CP`, `VNeID` C06):** đã có cảnh báo rõ ràng trên hồ sơ `hr_contract`; phần nộp API tự động chờ cổng pháp lý & đối tác ở [#62](https://github.com/DOS/Ludy/issues/62).
3. **Neo mã băm thật lên Blockchain DOS Chain (`ADR-0069` Giai đoạn 2):** tầng mã nguồn mở đã chạy LIVE; adapter kết nối DOS Chain triển khai ở tầng riêng tư Ludy Cloud.
4. **Tích hợp phụ mở rộng (tùy nhu cầu khách):** Liveness eKYC đối soát C06 ([#2535](https://github.com/DOS/Ludy/issues/2535)), nhập tệp từ OneDrive/Dropbox (hiện đã có Google Drive `drive.file`), đẩy tin nhắn WhatsApp Business, và chứng thư Adobe AATL mặc định cho gói Ludy Cloud (hiện hỗ trợ tự mang chứng thư `PKCS#12`/CSC).

### 4.3 5 hạng mục cố tình không làm (giữ ở Icebox theo [scope.md](../product/scope.md))
1. **Xin giấy phép tổ chức chứng thực hợp đồng điện tử (`CeCA`, Nghị định `248/2026/ND-CP`):** không bắt buộc khi Ludy chỉ là nền tảng giúp các bên tạo, gửi, ký và lưu hợp đồng; chỉ xét nếu DOS kinh doanh dịch vụ đứng tên chứng thực hợp đồng.
2. **Công chứng trực tuyến kiểu Mỹ (`DocuSign Notary` RON):** không phù hợp Luật Công chứng Việt Nam.
3. **Trình dựng luồng đa tập đoàn phức tạp (`Maestro`, Enterprise CPQ) & SAML/SCIM phức tạp:** đi ngược triết lý 1 người mở lên dùng ngay không cần cấu hình.
4. **Driver USB Token máy tính & Plugin Microsoft Word cục bộ:** phá vỡ trải nghiệm chạy web sạch 100%.
5. **Bắt buộc cài App iOS/Android riêng để ký:** web di động `375px` cho tỷ lệ hoàn tất ký cao hơn hẳn vì đối tác không phải tải app.
