# Đánh giá dịch vụ làm giàu & tự cập nhật dữ liệu kiểu Snov.io (#4995)

Trạng thái: **chỉ nghiên cứu và đánh giá phương án, chưa viết mã, chưa mở lại issue [#4995](https://github.com/DOS/Ludy/issues/4995), chưa ký hợp đồng nào.** Thực hiện ngày 2026-12-06 theo yêu cầu của chủ sở hữu (JOY), tiếp nối [kế hoạch CRM mục 10.4](../plan/crm.md#104-not-taken-from-clay), [nghiên cứu CRM](crm-reference-study.md) và đợt [#4987](https://github.com/DOS/Ludy/issues/4987). Bản đầy đủ tiếng Anh có dẫn nguồn: [data-enrichment-service-2026-12.md](data-enrichment-service-2026-12.md).

Lưu ý đọc số liệu: bảng giá, điều khoản API và quy định pháp lý dưới đây tổng hợp từ kết quả tìm kiếm tài liệu công khai ngày 2026-12-06 và kiểm tra mã nguồn hiện tại trong kho Ludy. Mọi báo giá bán lại (OEM) hoặc kết luận pháp lý chính thức đều cần xác nhận bằng văn bản với nhà cung cấp hoặc luật sư [#62](https://github.com/DOS/Ludy/issues/62) trước khi triển khai thương mại.

---

## 1. Kết luận nhanh cho chủ sở hữu

Bạn hỏi về 2 ý: **(A) tính năng tự động làm giàu & cập nhật dữ liệu công ty / người liên hệ ("people") trong CRM**, và **(B) khả năng cung cấp một dịch vụ bán/cung cấp dữ liệu kiểu Snov.io cho người dùng Ludy**. Kết luận rõ như sau:

1. **KHÔNG nên làm dịch vụ kiểu Snov.io chuyên bán/cung cấp kho dữ liệu cá nhân ("people") tại Việt Nam.**
   - **Rào cản pháp luật Việt Nam cực lớn:** Luật Bảo vệ dữ liệu cá nhân **91/2025/QH15** và **Nghị định 356/2025/NĐ-CP** (cùng có hiệu lực từ `01/01/2026`, thay Nghị định 13/2023/NĐ-CP) **cấm tuyệt đối hành vi mua, bán dữ liệu cá nhân (Điều 7)**, với mức phạt theo Điều 8 lên tới **10 lần khoản thu trái phép hoặc 3 tỷ đồng**. Email công việc gắn với tên cá nhân (`an.nguyen@example.com`), số di động riêng, chức danh gắn với cá nhân và mã số thuế hộ kinh doanh (`HKD`) đều là dữ liệu cá nhân.
   - **Rào cản bản quyền API quốc tế:** Các hãng như **Snov.io, Apollo.io, Hunter.io** đều cấm trong điều khoản chuẩn việc lấy dữ liệu của họ nhúng vào phần mềm SaaS để bán lại cho khách hàng khác (trừ khi ký hợp đồng OEM/Doanh nghiệp riêng rất đắt đỏ).
   - **Thực tế thị trường Việt Nam:** Các công ty 1 người (OPC) và doanh nghiệp nhỏ (SME) ở Việt Nam giao dịch chủ yếu qua **Zalo, điện thoại, mã số thuế (MST) và hóa đơn điện tử**, rất ít cập nhật trên LinkedIn như ở Mỹ/Âu. Kho dữ liệu ngoại kiểu Snov.io/Apollo bỏ sót phần lớn khách hàng nội địa Việt Nam.
2. **NGƯỢC LẠI, rất nên làm bản "thu gọn kiểu Ludy" cho 2 việc thực tế nhất: (1) Tự cập nhật trạng thái công ty theo MST và (2) Dy tự nhặt cập nhật liên hệ từ chính dữ liệu giao tiếp thật của công ty đó.**
   - Chi phí gần như bằng 0 hoặc rất thấp, đúng 100% khách hàng OPC/SME Việt Nam ([scope.md](../product/scope.md)), không vi phạm Luật 91/2025/QH15 vì dùng dữ liệu pháp nhân công khai + dữ liệu chính chủ (first-party) khách hàng đã gửi trực tiếp cho doanh nghiệp.
3. **Nếu vẫn muốn bán dịch vụ dữ liệu ăn tiền trên Ludy Cloud ở Giai đoạn 2:** Chỉ nên bán **gói credit tra cứu & giám sát doanh nghiệp (pháp nhân B2B)** qua hợp đồng đối tác hợp pháp tại Việt Nam (và tùy chọn nguồn email quốc tế có giấy phép OEM riêng cho nhóm SME xuất khẩu), tuyệt đối không bán kho danh bạ cá nhân trôi nổi.

---

## 2. Hiện trạng trong Ludy hôm nay (đã làm vs còn thiếu)

Từ đợt nghiên cứu Clay ngày 25/11 ([#4987](https://github.com/DOS/Ludy/issues/4987)), 7 lát cắt đầu đã làm xong trên nhánh chính nhưng **cổng tra cứu MST vẫn đang tắt mặc định (`TAX_LOOKUP_PROVIDER=off`)**:

| Phần đã có sẵn | Vấn đề giải quyết | Điểm còn thiếu so với ý muốn "tự cập nhật" |
|---|---|---|
| **Tra cứu MST khi tạo/nhập liên hệ** ([#4988](https://github.com/DOS/Ludy/issues/4988), [#4989](https://github.com/DOS/Ludy/issues/4989), [#4990](https://github.com/DOS/Ludy/issues/4990)) | Nhập MST 10/13 số gợi ý tên, địa chỉ, trạng thái hoạt động công ty; chặn MST 12 số cá nhân; không lưu cache hộ kinh doanh (`HKD`); không tự ghi đè ô người dùng đã gõ. | Mới tra **1 lần lúc tạo/nhập CSV (tối đa 50 dòng/lượt)**. Chưa tự kiểm tra lại định kỳ xem khách hàng cũ có đổi địa chỉ hay bị cảnh báo **"ngừng hoạt động / bỏ trốn"** chưa. |
| **Dy chuẩn bị trước cuộc họp** ([#4991](https://github.com/DOS/Ludy/issues/4991), [#4992](https://github.com/DOS/Ludy/issues/4992)) | Gom lịch sử cơ hội/báo giá/hóa đơn/tin nhắn + bấm 1 nút nhờ Dy đọc trang chủ website công ty đối phương để tóm tắt. | Chỉ chạy trên màn hình Cuộc họp; chưa tự đọc chữ ký email đến hoặc email bị trả về (`bounce`) để đề xuất cập nhật số điện thoại, chức vụ, email mới của người liên hệ. |
| **Danh sách "Cần chú ý"** ([#4993](https://github.com/DOS/Ludy/issues/4993), [#4994](https://github.com/DOS/Ludy/issues/4994)) | Báo khi khách mở báo giá, mở tài liệu ký, nhắn lại sau 7 ngày hoặc quá hạn hóa đơn. | Mới dựa trên sự kiện giao dịch; chưa có cảnh báo rủi ro MST đối tác hay email liên hệ bị hỏng. |
| **Icebox [#4995](https://github.com/DOS/Ludy/issues/4995)** | Kho lưu trữ các phần loại bỏ từ Clay: chợ dữ liệu, nguồn trả phí theo chuỗi (waterfall), mua/cào danh sách người liên hệ, gửi chuỗi email tự động không cần duyệt. | Đang đóng ở Icebox chờ quyết định của bạn. |

---

## 3. So sánh Snov.io với các đối thủ lớn & nguồn Việt Nam

*(Tỷ giá quy đổi ước lượng tham khảo: `1 USD ~ 25.400 VND`)*

| Nền tảng / Nguồn | Họ làm gì? | Giá công khai tham khảo (gói trả theo năm) | Cho phép bán lại / nhúng vào Ludy Cloud không? | Độ phù hợp với SME Việt Nam |
|---|---|---|---|---|
| **Snov.io** | Tìm email theo tên/tên miền, kiểm tra email sống/chết, lấy dữ liệu từ LinkedIn, gửi chuỗi email tự động + CRM. | Miễn phí: `0 đ` (50 credit)<br>Starter: `~743k VND/tháng` (`$29.25`, 1.000 credit + 75 token sđt/làm giàu)<br>Pro S: `~1.89 triệu/tháng` (`$74.25`, 5.000 credit)<br>Pro M-L: `~3.6 - 7.0 triệu/tháng` (`$141.75 - $276.75`) | **Không** trên gói thường (chỉ dùng cho nội bộ công ty mua tài khoản). API giới hạn 60 lượt/phút. | Yếu với khách hàng nội địa (Zalo/điện thoại); chỉ hợp nhóm bán hàng B2B ra nước ngoài / FDI. |
| **Apollo.io** *(lớn hơn Snov.io rất nhiều)* | Kho dữ liệu B2B khổng lồ toàn cầu + API làm giàu CRM + gửi email tự động. | Basic: `~1.24 triệu/người/tháng` (`~$49`)<br>Pro: `~2.0 triệu/người/tháng` (`~$79`)<br>Org: `~3.02 triệu/người/tháng` (`~$119`, tối thiểu 3 người)<br>*(1 credit/email, 8 credit/số di động)* | **Cấm** nhúng bán lại vào SaaS đa khách hàng trên gói chuẩn; bắt buộc đàm phán hợp đồng Enterprise/OEM riêng. | Mạnh toàn cầu, nhưng tính phí theo đầu người cao và dữ liệu SME nội địa VN rất mỏng. |
| **ZoomInfo** | "Ông lớn" dữ liệu doanh nghiệp Mỹ/Âu, sơ đồ tổ chức, tín hiệu mua hàng. | Từ `~380 triệu - 1,14 tỷ VND/năm` (`$15,000 - $45,000+/năm`, hợp đồng năm). | Chỉ bán theo hợp đồng doanh nghiệp/API tùy chỉnh. | Quá tầm và không hợp với khách OPC/SME của Ludy. |
| **Hunter.io** | Chuyên tìm & kiểm tra email theo tên miền công ty (`@tenmien.vn`). | Starter: `~864k VND/tháng` (`~$34`, 2.000 credit)<br>API riêng: `~1.27 triệu VND / 1.000 lượt tìm`, `~280k VND / 1.000 lượt kiểm tra`. | **Cấm tuyệt đối** phân phối lại email/kết quả kiểm tra sang khách hàng SaaS khác. Chỉ dùng được nếu khách tự mang chìa khóa API (**BYOK**). | Tốt cho công ty B2B có email tên miền riêng nếu cho tự gắn key BYOK. |
| **Lusha** | Thế mạnh số di động trực tiếp (Mỹ/Âu), nhấn mạnh tuân thủ GDPR. | Starter: `~950k/người/tháng` (`~$37.45`)<br>Pro (có API): `~1.33 - 4.44 triệu/người/tháng`<br>*(1 credit/email, 5 credit/số điện thoại)* | Chỉ phục vụ nội bộ công ty sử dụng. | Giá cao, ít số điện thoại SME Việt Nam. |
| **Clay** | Bảng điều phối nối chuỗi `150+` nguồn dữ liệu (waterfall) + tác nhân AI Claygent. | Launch: `~4.24 - 4.7 triệu VND/tháng` (`$167-$185`)<br>Growth: `~12.6 triệu VND/tháng` (`$495`)<br>*(1 hồ sơ đầy đủ tốn ~6-20 credit)* | Nền tảng cho khách hàng tự vận hành với credit hoặc key riêng. | Quá đắt và phức tạp với chủ doanh nghiệp nhỏ VN; chi phí credit dễ tăng bất ngờ. |
| **FullEnrich / Dropcontact** | Waterfall API tìm email/di động (FullEnrich) hoặc dọn trùng & đoán email không lưu kho cá nhân (Dropcontact). | FullEnrich từ `~737k VND/tháng` (`$29`, ~`1.000 - 1.500 VND`/email tìm được, ~`10k-15k VND`/di động); Dropcontact từ `~635k-1.27 triệu/tháng`. | Chấp nhận qua API doanh nghiệp / tích hợp CRM; dùng cho bán lại đại trà vẫn cần thỏa thuận thương mại riêng. | FullEnrich là thước đo giá vốn quốc tế tốt (`~1k VND`/email chuẩn). Dropcontact có tư duy rất hay: tính toán theo thuật toán thay vì tích trữ kho cá nhân trái luật. |
| **People Data Labs (PDL)** | Nhà cung cấp API dữ liệu thô chuyên cho phần mềm nhúng vào sản phẩm (DaaS). | Gói Dev từ `~2.49 triệu/tháng` (`$98`, ~350 credit); nhúng SaaS dùng hợp đồng thương mại riêng. | **Cho phép nhúng vào SaaS** nếu ký hợp đồng thương mại + tuân thủ Chính sách sử dụng dữ liệu (ADUP) + quy định thời gian lưu cache. | Là lựa chọn hiếm hoi cho phép mô hình SaaS nhúng hợp pháp, nhưng vẫn yếu dữ liệu SME nội địa VN. |
| **Nguồn doanh nghiệp Việt Nam** (`Casso IDKit`, `FiinGroup`, `Vietdata`, `Cổng ĐKKD`) | Dữ liệu **pháp nhân công ty** tại Việt Nam (MST, địa chỉ, người đại diện pháp luật, trạng thái thuế, ngành nghề, báo cáo tài chính). | Casso IDKit có mức thử miễn phí `1.000 - 5.000` lượt/key (giá gói lớn cần hỏi); FiinGroup/Vietdata báo giá hợp đồng B2B theo năm; VietQR v2 miễn phí sắp dừng `31/12/2026`. | **Pháp nhân công ty ít rủi ro PDPL hơn dữ liệu cá nhân**, nhưng vẫn cấm cào trộm (`masothue.com`, `tracuunnt` có CAPTCHA) và cần hợp đồng/văn bản cho phép nếu Ludy Cloud đứng ra cung cấp cho nhiều khách hàng. | **Phù hợp nhất cho SME Việt Nam**, đặc biệt để kiểm tra rủi ro hóa đơn & đối tác. |

---

## 4. Ba ranh giới pháp luật Việt Nam bắt buộc phải nhớ

Nếu Ludy đứng ra làm dịch vụ bán/cung cấp dữ liệu tại Việt Nam, 3 quy định sau quyết định ranh giới sống còn:

1. **Luật Bảo vệ dữ liệu cá nhân `91/2025/QH15` (hiệu lực `01/01/2026`):**
   - **Điều 7 cấm mua, bán dữ liệu cá nhân** dưới mọi hình thức (trừ trường hợp luật định).
   - **Điều 8 phạt tiền rất nặng:** lên tới **10 lần khoản thu có được từ hành vi vi phạm**, hoặc mức sàn tới **3 tỷ đồng**.
   - **Cảnh báo quan trọng:** Nhiều người lầm tưởng thông tin đăng công khai trên mạng (LinkedIn, website, Facebook) là "dùng tự do". Dưới luật Việt Nam, email dạng `ten@example.com`, số điện thoại cá nhân, chức danh gắn với tên một con người cụ thể vẫn là dữ liệu cá nhân: việc tự ý thu thập hàng loạt để xây kho dữ liệu bán lại hoặc gửi tiếp thị hàng loạt khi chưa có căn cứ pháp lý và sự đồng ý là rủi ro vi phạm trực diện.
2. **Nghị định `356/2025/NĐ-CP` (hướng dẫn Luật `91/2025/QH15`, hiệu lực `01/01/2026`, thay NĐ `13/2023`):**
   - Bắt buộc lập **Hồ sơ đánh giá tác động xử lý dữ liệu (DPIA)** và **Đánh giá tác động chuyển dữ liệu ra nước ngoài (TIA)** kèm sơ đồ luồng dữ liệu, thư bổ nhiệm DPO (nhân sự bảo vệ dữ liệu) theo cơ chế kiểm soát chặt trước khi làm. Doanh nghiệp nhỏ/startup được miễn trừ một số thủ tục DPIA/DPO trong 5 năm đầu **nhưng không miễn nếu xử lý dữ liệu rủi ro cao** (như môi giới/kinh doanh dữ liệu, lập hồ sơ theo dõi quy mô lớn). Phạt có thể tới 3 tỷ hoặc 5% doanh thu.
   - Nếu Ludy Cloud gửi tên + email + sđt người Việt ra máy chủ API bên Mỹ/Âu (Apollo, Snov.io, Clay, PDL) để làm giàu rồi bán lại cho khách, nghĩa vụ **TIA chuyển dữ liệu xuyên biên giới** lập tức phát sinh.
3. **Nghị định `91/2020/NĐ-CP` (Chống tin nhắn, thư điện tử, cuộc gọi rác):**
   - Cấm gửi email/SMS quảng cáo hoặc gọi tiếp thị khi **chưa có đồng ý trước (opt-in)** của người nhận; phải đối chiếu danh sách **Không quảng cáo (DNC)**, đúng khung giờ, có nút từ chối nhận ngay và lưu log đồng ý. Mô hình "mua list từ Snov.io rồi bắn chuỗi email tự động" đụng thẳng Nghị định 91/2020 và quy tắc nhân sự duyệt mọi tin nhắn của Ludy.

**Đường ranh pháp lý rõ ràng:**
- **Dữ liệu pháp nhân doanh nghiệp** (tên công ty, MST 10/13 số, địa chỉ trụ sở công ty, tình trạng hoạt động thuế): **Rủi ro thấp**, là nhu cầu hàng ngày của SME Việt Nam. *(Riêng Hộ kinh doanh `HKD` phải giữ quy tắc không lưu cache/không bán lại vì gắn với tên/CCCD chủ hộ).*
- **Dữ liệu cá nhân ("people" ngoài tổ chức):** **Rủi ro cực cao** nếu bán dưới dạng kho dữ liệu tìm kiếm/cung cấp ngoài tổ chức; nhưng nếu **Dy tự rút trích cập nhật từ chính email đến, lời mời họp hoặc hóa đơn gửi thẳng tới doanh nghiệp sử dụng Ludy (dữ liệu chính chủ 1st-party)** thì tổ chức khách hàng đang tự xử lý giao dịch của chính họ, an toàn pháp lý hơn rất nhiều (vẫn cần luật sư `#62` rà soát câu chữ chính sách).

---

## 5. Phân tách kiến trúc: Ludy OS (Mã nguồn mở) vs Ludy Cloud (Dịch vụ riêng)

Theo đúng [AGENTS.md](../../AGENTS.md), mã nguồn mở `DOS/Ludy` (giấy phép AGPL) phải chạy độc lập với `docker compose up` và không trói buộc vào dịch vụ riêng của DOS:

### 5.1 Phần nằm trong Ludy OS mã nguồn mở (tất cả mặc định tắt hoặc tự chạy nội bộ)
- **Tự cập nhật Công ty theo MST:** Dùng lại cổng `TaxLookupProvider` đã xây ở `#4988` để kiểm tra lại định kỳ (ví dụ mỗi quý hoặc ngay trước khi chốt báo giá/xuất hóa đơn) các khách hàng/nhà cung cấp đang có giao dịch mở. Nếu thấy MST chuyển trạng thái **"ngừng hoạt động / bỏ trốn"** hoặc đổi địa chỉ trụ sở, hiện thẻ đề xuất **"Cập nhật / Cảnh báo rủi ro"**, người dùng bấm 1 nút để xác nhận (không tự ghi đè dữ liệu người dùng tự sửa).
- **Vệ sinh Email & cảnh báo thư trả về (`bounce`):** Tự kiểm tra cú pháp & bản ghi DNS `MX` của tên miền trước khi gửi (không qua bên môi giới dữ liệu thứ 3). Khi email gửi đi bị trả về cứng (`hard bounce`), tự gắn cờ trên hồ sơ liên hệ + đưa vào mục `Cần chú ý` để sales đi xin số Zalo/email mới.
- **Tự cập nhật "People" từ chính dữ liệu của tổ chức (Dy đề xuất, người duyệt):** Khi khách hàng gửi email đến Hộp thư/Email, nhận lịch họp hoặc gửi file báo giá/hợp đồng, Dy (qua đồng hồ ngân sách AI `packages/agent`, đánh dấu `tainted: true`) đọc **chữ ký email / đầu mối liên hệ** để phát hiện số điện thoại mới, chức danh mới, hoặc tên miền công ty mới -> hiện thẻ nhỏ `"Đề xuất cập nhật: Chức vụ cũ -> Giám đốc kinh doanh (từ email ngày 05/12)"` để nhân viên bấm **Đồng ý** hoặc **Bỏ qua**.
- **Tùy chọn BYOK (Khách tự cắm key):** Nếu doanh nghiệp tự cài hoặc SME xuất khẩu muốn dùng dịch vụ ngoài (như Hunter/PDL/Casso), họ tự nhập API key của chính tài khoản họ mua (mã hóa riêng từng tổ chức), chịu trách nhiệm pháp lý và chi phí trực tiếp với nhà cung cấp đó.

### 5.2 Phần chỉ nằm ở tầng riêng `Ludy Cloud` (nếu mở dịch vụ bán credit ở Giai đoạn 2)
- Nếu khách dùng `Ludy Cloud` không muốn tự đi đăng ký tài khoản Casso/FiinGroup/PDL, DOS có thể mở một **Gateway bán credit làm giàu dữ liệu** ở repo riêng của Ludy Cloud, cắm vào đúng giao diện `Provider` của Ludy OS qua biến môi trường máy chủ.
- Tầng riêng này lo: (1) ký hợp đồng OEM/bán lại hợp pháp với nhà cung cấp dữ liệu, (2) ví credit trả trước theo từng tổ chức, (3) chặn ngưỡng ngân sách & xuất hóa đơn GTGT.

---

## 6. So sánh 3 phương án kinh doanh & chi phí ước tính

| Tiêu chí | Phương án 1: Bản thu gọn thuần Ludy - Tự cập nhật Công ty & dữ liệu chính chủ (**Khuyên làm trước**) | Phương án 2: Bán gói credit B2B tích hợp trên Ludy Cloud (Giai đoạn 2) | Phương án 3: Dịch vụ kiểu Snov.io bán kho dữ liệu People (**Không khuyến nghị**) |
|---|---|---|---|
| **Sản phẩm cụ thể** | Bật/hoàn thiện tra cứu MST + **tự kiểm tra MST rủi ro/đổi địa chỉ** + **kiểm tra email MX & bounce** + **Dy đọc chữ ký email / trang chủ công ty để đề xuất cập nhật liên hệ**. Mở lỗ cắm BYOK nếu khách muốn tự nối dịch vụ ngoài. | Gồm Phương án 1 **cộng thêm** ví bán credit ngay trong Ludy Cloud cho **tra cứu pháp nhân VN** (và có thể thêm tìm email B2B quốc tế qua hợp đồng OEM riêng cho khách xuất khẩu). | Dịch vụ tìm kiếm & tải danh sách hàng nghìn cá nhân VN (email, sđt, chức danh) theo credit, giống Snov.io / Apollo. |
| **Chi phí vốn & vận hành ước tính** | - Tra cứu MST: dùng key/hạn mức starter `1.000-5.000` lượt (hoặc khách tự mang key)<br>- Kiểm tra MX & bounce: `~0 đ`<br>- Dy đọc chữ ký email (một lệnh AI nhỏ): `~13 - 50 VND / lần` (~`$0.0005-$0.002`), tính vào đồng hồ AI sẵn có. | Ước lượng tham chiếu:<br>- **Gói MST/Pháp nhân VN (nếu mua sỉ OEM):** giá vốn mục tiêu `200 - 1.000 VND`/lượt -> bán `1.000 - 2.500 VND`/lượt (biên gộp ~60-80%).<br>- **Email B2B quốc tế (tham chiếu giá FullEnrich/PDL OEM):** vốn `~1.000 - 2.500 VND`/email chuẩn (`$0.04-$0.10`) -> bán `~2.000 - 5.000 VND`/credit. | Dữ liệu B2B cũ đi ~25-30%/năm, tốn đội cào/làm sạch liên tục, hợp đồng OEM tối thiểu `250 triệu - 1,2 tỷ VND/năm`, rất khó thu hồi vốn ở phân khúc SME trả phí `300k-1 triệu/tháng`. |
| **Rủi ro pháp lý VN** | **Thấp.** Không mua bán dữ liệu cá nhân; không lưu cache hộ kinh doanh; doanh nghiệp tự xử lý dữ liệu giao dịch của chính mình. | **Trung bình (kiểm soát được nếu bán dữ liệu công ty trước).** Bắt buộc có hợp đồng OEM cho phép bán lại + luật sư `#62` duyệt trước khi mở bất kỳ dữ liệu email/sđt cá nhân nào. | **Rất cao / Nguy cơ vi phạm Điều 7 Luật `91/2025/QH15`** (phạt tới `10 lần` doanh thu hoặc `3 tỷ VND`), cộng rủi ro NĐ `356` & NĐ `91/2020`. |
| **Lợi thế cạnh tranh** | **Gắn chặt CRM + Kế toán/Hóa đơn:** cảnh báo kịp thời nếu khách sắp xuất hóa đơn cho công ty bỏ trốn; tự gom Zalo/sđt từ thư & tin nhắn thật mà Apollo/Snov.io không bao giờ có. | Dễ bán thêm (upsell) trên Ludy Cloud khi khách đã dùng CRM + Hóa đơn; đúng định hướng tính năng thu phí bổ sung trên cloud. | Đụng đầu trực diện Apollo/Snov.io ở mảng quốc tế và vướng luật ở mảng nội địa. |

---

## 7. Những việc cần con người xác nhận trước khi mở code

| # | Việc cần làm | Ai làm | Vì sao bắt buộc trước khi làm/bán? |
|---|---|---|---|
| 1 | **Hỏi Casso bằng văn bản (Open Platform IDKit):** Một ứng dụng Casso có được dùng phục vụ nhiều công ty khách hàng trên Ludy Cloud không, có cho phép cache 24h & điền vào CRM không, và bảng giá trả phí sau mức 5.000 lượt miễn phí là bao nhiêu? | Chủ sở hữu (JOY) hoặc Điều phối viên gửi thư | Đây là điều kiện đã ghi sẵn ở `crm.md` §10.5 trước khi bật `TAX_LOOKUP_PROVIDER=casso` mặc định trên cloud. |
| 2 | **Luật sư [#62](https://github.com/DOS/Ludy/issues/62) rà soát Luật `91/2025/QH15` & NĐ `356/2025`:** Xác nhận ranh giới xử lý dữ liệu hộ kinh doanh (`HKD`), việc Dy rút trích chữ ký email đến (lát cắt E3), và điều kiện pháp lý nếu Giai đoạn 2 mở bán gói credit tra cứu đối tác B2B. | Luật sư ([#62](https://github.com/DOS/Ludy/issues/62)) | Tránh rủi ro vi phạm Điều 7 (mua bán dữ liệu cá nhân) và thủ tục DPIA/TIA. |
| 3 | **Xin báo giá OEM (chỉ cần nếu bạn chọn Phương án 2):** Hỏi thẳng FiinGroup / Vietdata (cho dữ liệu công ty VN) hoặc People Data Labs (cho dữ liệu B2B quốc tế) về điều khoản cho phép tích hợp bán lại trong SaaS. | Chủ sở hữu (JOY) | Điều khoản gói tự đăng ký của Apollo, Hunter, Snov.io đều không cho bán lại. |

---

## 8. Lộ trình gợi ý nếu mở triển khai (chưa tạo issue nào)

1. **Bước chuẩn bị (chỉ có con người làm):** Xác nhận với Casso + hỏi ý kiến luật sư `#62`.
2. **Nếu đi Phương án 1 (Khuyên làm trước):**
   - **E1 (Tự cập nhật công ty):** Tự kiểm tra định kỳ MST của khách/nhà cung cấp đang có giao dịch mở để báo đổi địa chỉ hoặc cảnh báo MST ngừng hoạt động/bỏ trốn (1 nút duyệt).
   - **E2 (Vệ sinh email & bounce):** Kiểm tra DNS `MX` + tự báo trên hồ sơ & thẻ `Cần chú ý` khi email gửi đi bị trả về cứng.
   - **E3 (Dy tự cập nhật liên hệ từ giao tiếp thật):** Dy đọc chữ ký email đến -> đề xuất thêm số điện thoại/chức danh mới vào hồ sơ liên hệ (`tainted: true`, người bấm 1 nút duyệt).
3. **Nếu mở rộng sang Phương án 2 (Giai đoạn 2 trên Ludy Cloud):** Xây lỗ cắm BYOK ở Ludy OS + Gateway bán gói credit pháp nhân B2B trong tầng riêng Ludy Cloud sau khi có hợp đồng OEM và chữ ký luật sư `#62`.
