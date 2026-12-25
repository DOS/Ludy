<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Đối sánh Ludy AI Meeting Notes với Top Toàn cầu và Việt Nam (2026-12-25)

Trạng thái: bảng đối sánh năng lực và **phân tích trung thực các khoảng trống còn lại** cập nhật ngày `2026-12-25` (bản tiếng Anh: [meetings-competitors-and-ai-2026.md](meetings-competitors-and-ai-2026.md); tài liệu nghiên cứu nền trước đó: [meetings-research.vi.md](../plan/meetings-research.vi.md)).

Lăng kính đánh giá: công ty một thành viên (OPC) và doanh nghiệp nhỏ và vừa (SME) tại Việt Nam ([scope.md](../product/scope.md)). Mọi tiêu chí được chấm theo khả năng dùng hằng tháng không cần thiết lập rườm rà, ghi không bot, mã nguồn mở tự cài đặt được (`docker compose up`, `AGPL-3.0`), minh bạch chi phí AI (`Vy` (`gm`) là trợ lý hội thoại duy nhất, cốt lõi chạy 100% khi tắt AI, con người luôn duyệt thao tác gửi tin, đường dẫn và tiền bạc), và phù hợp Luật Bảo vệ dữ liệu cá nhân `91/2025/QH15` cùng Nghị định `356/2025/NĐ-CP`.

> **Quy ước trạng thái:**
> - **LIVE (`v0.3.99`)**: đã phát hành và xác nhận đang chạy thực tế trên Production (`6d7eadac45`, Batch 99, [PR #12941](https://github.com/DOS/Ludy/pull/12941))
> - **Đã merge `dev` (Batch 100)**: đã merge vào `dev`, gắn nhãn `ready-for-prod`, chờ đợt phát hành Production tiếp theo
> - **Đang làm (Đợt 4K)**: đã được chủ sở hữu duyệt ngày `2026-12-25`, đang thiết kế/triển khai
> - **Một phần**: bị giới hạn ở gói cao, bản beta hoặc mới đáp ứng một phần
> - **Chưa có**: chưa xây dựng hoặc chủ động để Icebox

---

## 1. Vị thế hiện tại của Ludy AI Meeting Notes (`2026-12-25`)

- **Đã chạy LIVE trên Production (`v0.3.99`, bản build `6d7eadac45`):**
  - **Ghi âm không bot trên đủ 4 nền tảng:** Web (micro/thẻ trình duyệt), Chrome Extension (thanh ghi âm nổi bọc Shadow DOM kín trên Google Meet/Zoom/Teams kèm hàng đợi tự gửi lại khi mất mạng, [#12817](https://github.com/DOS/Ludy/issues/12817)), Desktop App (macOS/Windows ghi âm hệ thống, bắt được Zalo PC, Zoom/Teams cài máy, tự nhận diện cuộc họp thông minh, [#12818](https://github.com/DOS/Ludy/issues/12818)), Mobile App (ghi họp trực tiếp và ngoại tuyến kèm ghi chú nhanh, [#12747](https://github.com/DOS/Ludy/issues/12747)), cùng nhập file ghi âm/video và lấy bản ghi sau họp từ Google Meet, Zoom, Microsoft Teams.
  - **Ghi chú song song kiểu Granola + Đánh dấu khoảnh khắc 1 chạm kiểu Fathom:** Người dùng gõ ý thô lúc họp để AI ghép với bản chép lời thành biên bản nâng cao có dẫn nguồn gốc (4H-2, [#12746](https://github.com/DOS/Ludy/issues/12746)) và bộ 5+1 nút đánh dấu khoảnh khắc chuẩn hóa (`Quyết định`, `Giá/Chốt`, `Việc cần làm`, `Rủi ro`, `Câu hỏi` + `Quan trọng`) đồng bộ xuyên suốt cả 4 nền tảng: Web (`Alt+1..5`, [#12745](https://github.com/DOS/Ludy/issues/12745)), Mobile ([#12747](https://github.com/DOS/Ludy/issues/12747)), Chrome Extension ([#12817](https://github.com/DOS/Ludy/issues/12817)) và Desktop ([#12818](https://github.com/DOS/Ludy/issues/12818)).
  - **Liên thông gốc toàn bộ hệ điều hành doanh nghiệp Ludy:** Tự động gắn Khách hàng/Cơ hội/Dự án (4F-2, [#12633](https://github.com/DOS/Ludy/issues/12633)), Buồng điều khiển sau họp (4G-1, [#12685](https://github.com/DOS/Ludy/issues/12685)), Tổng hợp chuỗi họp theo Khách hàng/Cơ hội/Dự án (4G-2, [#12686](https://github.com/DOS/Ludy/issues/12686)), Xuất bộ biên bản chuỗi họp PDF A4 / Markdown / Chia sẻ sạch kèm lọc che PII và link nhạy cảm (4I-3, [#12819](https://github.com/DOS/Ludy/issues/12819) + [PR #12872](https://github.com/DOS/Ludy/pull/12872)), Thẻ chuẩn bị trước họp & Chương trình họp kế thừa 1 chạm trên Web (4J-1, [#12886](https://github.com/DOS/Ludy/issues/12886)), và Màn hình "Hôm nay họp gì & Việc cần làm" ngoại tuyến trên Mobile (4J-3, [#12888](https://github.com/DOS/Ludy/issues/12888)).
  - **AI tối ưu tiếng Việt, quyền riêng tư & pháp lý:** Trợ lý trực tiếp lúc họp (4A), dịch trực tiếp đa ngôn ngữ, Highlight Reels & xuất PDF (4B), sức khỏe ghi âm & tự phục hồi khi rớt mạng (4F-1, [#12632](https://github.com/DOS/Ludy/issues/12632)), mẫu biên bản tiếng Việt, từ điển chuyên ngành, che thông tin nhạy cảm, hỏi đáp xuyên nhiều cuộc họp qua trợ lý `Vy` (`gm`) có trích dẫn dòng gốc, máy chủ MCP, webhook chỉ bắn sau khi người duyệt, bản ghi đồng ý & nút thông báo ghi âm tiếng Việt 1 chạm, xoá bằng huỷ khoá mã hoá (crypto-shredding), đồng hồ ngân sách AI và chạy đủ cốt lõi khi tắt AI.
- **Đã merge vào `dev` (chờ Batch 100 `v0.3.100` lên Production):**
  - **4J-2 Web Hộp việc sau họp tập trung & Đẩy 1 chạm sang Dự án/CRM** ([#12887](https://github.com/DOS/Ludy/issues/12887), [PR #12919](https://github.com/DOS/Ludy/pull/12919)): lọc nhanh theo độ gấp (`Tất cả`, `Quá hạn`, `Hôm nay`, `Tuần này`), lọc theo từng nhân sự và cuộc họp, đánh dấu hoàn thành/hoàn tác tại chỗ, sửa hạn/người phụ trách tại chỗ, đẩy sang Dự án và tạo theo dõi CRM chỉ 1 chạm (có xác nhận của người dùng và bảo vệ phân quyền RLS chặt chẽ).
- **Đang triển khai (Đợt 4K, đã duyệt ngày `2026-12-25`):**
  - **4K-1:** Tìm kiếm toàn văn tức thì qua tất cả bản chép lời, ghi chú & khoảnh khắc có tô sáng đoạn khớp + nhảy thẳng tới đúng giây audio trên Web.
  - **4K-2:** Thư viện trích đoạn quan trọng (Highlight Clips) lọc theo Khách hàng / Cơ hội / Dự án & loại khoảnh khắc + sao chép sạch hoặc chèn nhanh vào nháp Báo giá/Email (có người duyệt) trên Web.
  - **4K-3:** Tìm kiếm nhanh cuộc họp, bản chép lời & khoảnh khắc trên Mobile (kèm tìm trong dữ liệu đã lưu khi ngoại tuyến).

---

## 2. So sánh Ludy vs Top Toàn cầu (Global)

| Tiêu chí | Ludy AI Meeting Notes | Granola | Fathom | Fireflies.ai | tl;dv | Krisp | Notion AI |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Định vị chính** | AI-first không bot + nối sâu toàn bộ OS doanh nghiệp (CRM, Dự án, Ký số, Tài chính) | Ghi chú không bot cao cấp, mở rộng từ ghi chú thô của người dùng | Ghi không giới hạn miễn phí tốt nhất cho Zoom/Meet/Teams | Tự động hóa CRM, kho ký ức cuộc họp & phân tích Sales | Cắt clip chia sẻ nhanh, báo cáo đa cuộc họp, chuẩn GDPR | Số 1 lọc nhiễu âm thanh + ghi không bot | Gắn sẵn vào không gian tài liệu & dự án Notion |
| **Ghi không bot (Web / Ext / Desktop / Mobile)** | **LIVE** (đủ cả 4 nền tảng) | **Có** (macOS, Win, iOS, Android, Watch) | **Một phần** (chủ yếu dùng bot; không bot mới beta) | **Chưa có** (chủ yếu dùng bot) | **Chưa có** (chủ yếu dùng bot) | **Có** (Desktop ghi không bot) | **Có** (ghi trên app không bot) |
| **Ghi Zalo PC / Họp trực tiếp / Ngoại tuyến** | **LIVE** (Desktop ghi Zalo PC + Mobile ngoại tuyến 4H-3/4J-3) | **Có** (âm thanh hệ thống + gọi điện iPhone) | **Chưa có** (tập trung Zoom/Meet/Teams) | **Một phần** (upload file thủ công) | **Chưa có** (tập trung Zoom/Meet/Teams) | **Có** (âm thanh hệ thống mọi app) | **Một phần** (ghi micro trực tiếp) |
| **Ghi chú song song (gõ ý thô, AI mở rộng có dẫn nguồn)** | **LIVE** (4H-2) | **Chuẩn mực thị trường** | **Chưa có** | **Chưa có** | **Một phần** (ghi chú timestamp thủ công) | **Chưa có** | **Có** |
| **Đánh dấu khoảnh khắc 1 chạm lúc đang họp** | **LIVE** (5 nút chuẩn hóa trên đủ 4 nền tảng) | **Chưa có** | **Có** (nút highlight mạnh) | **Một phần** (soundbites sau họp) | **Có** (gắn thẻ & cắt clip mạnh) | **Chưa có** | **Chưa có** |
| **Chất lượng Tiếng Việt & trộn Việt-Anh** | **LIVE** (thiết kế gốc tiếng Việt + từ điển; chờ đo WER độc lập) | **Một phần** (không tối ưu riêng) | **Một phần** (cơ bản) | **Một phần** (có tiếng Việt; đa ngôn ngữ beta) | **Một phần** (cơ bản) | **Một phần** (mạnh nhất tiếng Anh) | **Một phần** (16 ngôn ngữ; nhãn người nói ưu tiên tiếng Anh) |
| **Hỏi đáp AI xuyên nhiều cuộc họp có trích dẫn dòng gốc** | **LIVE** (qua trợ lý `Vy` (`gm`) + chuỗi Khách hàng/Dự án) | **Có** (chat toàn bộ ghi chú nhóm có trích dẫn) | **Có** (Ask Fathom) | **Có** (AskFred; tính phí AI credit) | **Có** (báo cáo AI đa cuộc họp) | **Một phần** (chủ yếu từng cuộc) | **Có** (Notion Q&A xuyên workspace) |
| **Tích hợp sâu CRM / Dự án / Báo giá / Ký số / Tài chính** | **LIVE** (nằm sẵn trong 1 OS; 4J-2 đẩy Dự án/CRM 1 chạm trên `dev`) | **Một phần** (nối ngoài Zapier/MCP) | **Có** (sync HubSpot/Salesforce/Close; gói cao đủ trường) | **Có** (sync nhiều CRM ngoài) | **Có** (sync CRM ngoài) | **Một phần** (tích hợp cơ bản) | **Một phần** (trong nội bộ Notion) |
| **Xuất bộ biên bản chuỗi họp theo Khách hàng / Dự án** | **LIVE** (PDF A4, Markdown, Chia sẻ sạch kèm lọc PII, 4I-3) | **Một phần** (xem theo Người/Công ty) | **Chưa có** (chủ yếu từng cuộc) | **Một phần** (theo kênh/chủ đề) | **Có** (báo cáo đa cuộc họp) | **Chưa có** | **Một phần** (tổng hợp thủ công) |
| **Chuẩn bị trước họp & Chương trình họp kế thừa** | **LIVE** (Web 4J-1 + Mobile 4J-3) | **Một phần** (xem ghi chú cũ theo lịch) | **Một phần** (danh sách cơ bản) | **Một phần** (tóm tắt trước họp) | **Một phần** | **Chưa có** | **Một phần** (tự thiết lập) |
| **Hộp việc sau họp tập trung (lọc quá hạn/nhân sự)** | **Đã merge `dev`** (4J-2, Batch 100) + **LIVE** Mobile (4J-3) | **Một phần** | **Một phần** (danh sách cơ bản) | **Có** (task tracker tốt) | **Có** (theo dõi việc sau họp) | **Một phần** (theo từng cuộc) | **Một phần** (database tự dựng) |
| **Tìm kiếm toàn văn tức thì & Thư viện trích đoạn (Clips)** | **Đang làm (Đợt 4K)** (tìm kiếm cơ bản & Reels đã LIVE) | **Có** (tìm kiếm tốt) | **Có** (cắt clip rất mạnh) | **Có** (tìm kiếm & soundbites mạnh) | **Dẫn đầu thị trường** (thư viện clip & tìm kiếm) | **Một phần** | **Có** (tìm kiếm workspace) |
| **Lọc nhiễu âm thanh (Noise Cancellation) cấp phần cứng** | **Chưa có** (dùng lọc nhiễu mặc định trình duyệt/OS) | **Chưa có** | **Chưa có** | **Chưa có** | **Chưa có** | **Số 1 thị trường** | **Chưa có** |
| **Pháp lý, Xin đồng ý (Luật 91/2025 VN) & Tự cài đặt** | **LIVE** (bản ghi đồng ý, thông báo 1 chạm, huỷ khoá mã hoá, không train AI, tự cài AGPL) | **Một phần** (từng vướng kiện quyền riêng tư 7/2026) | **Có** (chuẩn doanh nghiệp Mỹ) | **Một phần** (từng vướng kiện dấu giọng nói BIPA) | **Có** (mạnh GDPR châu Âu) | **Có** (xử lý âm thanh trên máy) | **Có** (chuẩn doanh nghiệp cloud) |
| **Minh bạch chi phí & Chạy đủ khi tắt AI** | **LIVE** (`0 đ`/ghế mã nguồn mở, đồng hồ ngân sách AI, cốt lõi chạy 100% khi tắt AI) | **Một phần** (~`$14`/người; bản free nhớ 30 ngày) | **Có** (free ghi không giới hạn; Pro `$15-$25`/người) | **Một phần** (`$10-$19`/người + AI credit) | **Một phần** (gói trả phí theo ghế) | **Một phần** (free 2 tóm tắt/ngày; ~`$8`/người) | **Một phần** (cần gói Business/AI trả phí) |

---

## 3. So sánh Ludy vs Top Việt Nam

| Tiêu chí | Ludy AI Meeting Notes | MISA AMIS OneAI | 1Office AI Meeting | NoteX AI (Sota Labs) | MiRA / CIAXI | VAIS (Origin-M) / Viettel AI / FPT.AI / VNPT |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Mô hình sản phẩm** | Ứng dụng hoàn chỉnh + Hệ điều hành SME/OPC (Mã nguồn mở, tự cài được) | Tích hợp trong bộ phần mềm MISA AMIS | Thư ký số nằm trong bộ 1Office | App ghi chú họp AI độc lập (Mobile + Web) | Sản phẩm bán doanh nghiệp theo demo (B2B) | Chủ yếu bán **API/Engine chuyển giọng nói thành chữ** cho doanh nghiệp tự tích hợp |
| **Độ dễ dùng cho OPC / SME (1 người dùng ngay)** | **LIVE** (mặc định dùng ngay, không cần cài đặt rườm rà) | **Một phần** (hợp nhất khi đã mua hệ MISA) | **Một phần** (hợp nhất khi đã dùng 1Office) | **Có** (`199k-499k đ`/tháng) | **Một phần** (triển khai theo hợp đồng demo) | **Chưa có** (cần đội kỹ thuật tự dựng app) |
| **Ghi không bot đủ 4 nền tảng (Web/Ext/Desktop/Mobile)** | **LIVE** (đủ 4 nền tảng + 5 nút khoảnh khắc) | **Một phần** (gắn trong phòng họp/app AMIS) | **Một phần** (gắn trong 1Office) | **Có** (Mobile + Web) | **Có** (Desktop ghi âm hệ thống + dịch trực tiếp) | **Một phần** (tuỳ sản phẩm tích hợp) |
| **Độ chính xác tiếng Việt (giọng 3 miền, chuyên ngành)** | **LIVE** (tối ưu tiếng Việt + từ điển; chờ bộ đo WER độc lập) | **Có** (tối ưu nghiệp vụ Việt) | **Có** (tốt cho văn phòng Việt) | **Một phần** (tự công bố `99,2%`, chưa có kiểm chứng độc lập) | **Có** (tiếng Việt + dịch 60+ ngôn ngữ) | **Rất mạnh về lõi nhận dạng giọng Việt (STT)** |
| **Trải nghiệm AI-first hiện đại (ghi chú song song + khoảnh khắc 1 chạm + hỏi đáp xuyên họp + chuẩn bị trước họp)** | **LIVE** (Đợt 4A-4J) + **Đang làm Đợt 4K** | **Một phần** (tóm tắt & giao việc cơ bản) | **Một phần** (tóm tắt & tạo biên bản cơ bản) | **Một phần** (tóm tắt, quyết định, việc từng người) | **Một phần** (nối ChatGPT/Claude hỏi đáp) | **Chưa có** (chỉ mạnh khâu chép lời STT) |
| **Liên thông sâu CRM, Dự án, Báo giá, Ký số, Tài chính** | **LIVE** (liên thông gốc toàn hệ thống + người duyệt) | **Có** (liên thông hệ MISA AMIS) | **Có** (liên thông hệ 1Office) | **Chưa có** (đứng độc lập) | **Chưa có** (chủ yếu xuất file/biên bản) | **Chưa có** (không có hệ sinh thái app nghiệp vụ) |
| **Tự lưu trữ dữ liệu (Self-hosted) & Mã nguồn mở** | **LIVE** (`AGPL-3.0`, chạy 1 lệnh `docker compose up`) | **Chưa có** (Cloud đóng) | **Chưa có** (Cloud đóng) | **Chưa có** (Cloud đóng) | **Một phần** (gói On-premise doanh nghiệp lớn) | **Có** (gói On-premise giá doanh nghiệp/nhà nước) |

---

## 4. Tổng kết thẳng thắn: Điểm thắng & 4 khoảng trống ưu tiên

### 3 lợi thế bền vững của Ludy
1. **Lợi thế hệ sinh thái gốc (Native Business OS):** Các công cụ toàn cầu đứng rời rạc và phải bán gói đắt để đồng bộ chắp vá sang CRM bên ngoài. Ludy kết nối trực tiếp biên bản đã duyệt vào CRM, Báo giá, Ký số, Dự án, Tài chính, Lịch và Hộp thư ngay trong cùng một hệ thống.
2. **Trải nghiệm hiện đại ngang top Global nhưng chuẩn tiếng Việt & Luật Việt Nam:** Kết hợp ghi không bot + ghi chú song song kiểu Granola, đánh dấu khoảnh khắc 1 chạm trên đủ 4 nền tảng kiểu Fathom, cùng quy trình xin đồng ý, huỷ khoá mã hoá và tự cài đặt phù hợp Luật `91/2025/QH15`.
3. **Chi phí minh bạch & an toàn khi tắt AI:** Một đội 5 người dùng Fathom/Fireflies/Granola tốn khoảng `2-2,6 triệu đồng`/tháng chỉ riêng cho ghi chú họp; Ludy minh bạch chi phí bằng đồng hồ ngân sách AI và giữ 100% tính năng cốt lõi hoạt động kể cả khi tắt AI.

### 4 khoảng trống thật sự cần đóng tiếp
1. **Tìm kiếm toàn văn tức thì & Thư viện trích đoạn (Highlight Clips)** *(đang triển khai ở Đợt 4K)*: bắt kịp thế mạnh của tl;dv và Fathom trong việc tìm lại đúng câu khách nói trong 1 giây và chèn nhanh vào Báo giá hoặc Email (có người duyệt).
2. **Hoàn thiện kênh phân phối ứng dụng:** đẩy gói Chrome Extension mới (`ext-v0.3.2` và tiếp theo `ext-v0.3.3` kèm thanh nổi 4I-1) lên Chrome Web Store, và hoàn tất chứng thư ký số (code signing) cho Desktop App macOS/Windows để cài 1 chạm không bị hệ điều hành cảnh báo.
3. **Bộ đo kiểm độ chính xác tiếng Việt (WER) độc lập:** xây tập âm thanh họp thật của SME Việt (giọng 3 miền, pha tiếng Anh chuyên ngành) để công bố số liệu kiểm chứng thay vì tự nhận.
4. **Lọc nhiễu âm thanh cấp phần cứng & bảng chấm điểm cuộc gọi bán hàng (Sales Scorecards):** Krisp dẫn đầu về khử nhiễu DSP và Fireflies/tl;dv mạnh về chấm điểm sales; nên cân nhắc ở giai đoạn sau khi đã hoàn thiện tìm kiếm, thư viện trích đoạn và phát hành ứng dụng.
