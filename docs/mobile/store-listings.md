<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Store Listings: Ludy Mobile v0.1.0 (`vi` and `en`)

Store metadata copy for **Ludy Mobile v0.1.0** (Apple App Store Connect and Google Play Console), matching shipped Phase 2a and Phase 2b capabilities (`#4880`, `#4881`, `#4882`, `#4883`, `#4887`, `#5636`, `#5637`, `#5661`).

> **Scope rule:** Every line below describes only features already shipped in `apps/mobile/src/` (Cần duyệt, Hội thoại Engage, Chụp chứng từ ngoại tuyến, Tra cứu khách & ghi chú nhanh). Unshipped Phase 3 (in-person meeting recording) and Phase 4 (money glance tiles, staff leave/check-in) items are intentionally excluded. Do not submit publicly until [#62](https://github.com/DOS/Ludy/issues/62) is cleared; see [store-runbook.md](./store-runbook.md).

---

## 1. App Identity, Categories & URLs

| Field | Value | Notes |
| --- | --- | --- |
| **Bundle ID / Package** | `vn.ludy.app` | Matches `apps/mobile/app.config.ts` |
| **Primary Language** | Vietnamese (`vi`) | Default locale (`DEFAULT_LOCALE = 'vi'`) |
| **Secondary Language** | English (`en`) | Supported in `apps/mobile/src/i18n.ts` |
| **Primary Category** | Business (`Kinh doanh`) | Apple & Google Play |
| **Secondary Category (Apple)** | Productivity (`Năng suất`) | Optional |
| **Age Rating** | `4+` (App Store) / `Everyone` (Google Play) | B2B workspace app, no ads |
| **Privacy Policy URL** | `https://ludy.vn/privacy` | Must be reviewed under `#62` before public release |
| **Support & Marketing URL** | `https://ludy.vn` | Public website |

---

## 2. Vietnamese Metadata (`vi`, Primary)

### App Name (<= 30 ký tự)
`Ludy` (4 ký tự)

### Subtitle / Tiêu đề phụ (Apple App Store, <= 30 ký tự)
`Duyệt việc, Khách & Chứng từ` (28 ký tự)

### Short Description / Mô tả ngắn (Google Play, <= 80 ký tự)
`Duyệt chi, trả lời khách đa kênh, chụp chứng từ và tra cứu khách cho SME.` (73 ký tự)

### Promotional Text / Văn bản quảng bá (Apple App Store, <= 170 ký tự)
`Xử lý việc gấp khi đi ra ngoài: duyệt đề xuất bằng Face ID, trả lời khách Zalo OA có AI soạn sẵn, chụp hóa đơn gửi Kế toán và tra cứu khách trước cuộc gọi.` (155 ký tự)

### Keywords / Từ khóa (Apple App Store, <= 100 ký tự)
`Ludy,duyệt chi,kế toán,Zalo OA,chăm sóc khách hàng,CRM,chụp hóa đơn,chứng từ,SME,doanh nghiệp` (93 ký tự)

### Full Description / Mô tả đầy đủ (`vi`)

```text
Ludy Mobile là ứng dụng đồng hành trên điện thoại dành cho chủ doanh nghiệp và đội ngũ đang sử dụng hệ thống điều hành doanh nghiệp Ludy. Khi bạn di chuyển ngoài văn phòng, Ludy giúp xử lý nhanh những việc cần phản hồi ngay mà không cần mở máy tính.

4 VIỆC CỐT LÕI ĐÃ SẴN SÀNG TRONG BẢN 0.1.0:

1. Cần duyệt (Duyệt việc liên ứng dụng)
- Xem danh sách đề xuất và yêu cầu đang chờ quyết định từ Tài chính, Nhân sự, Mạng xã hội và Bán hàng & Ads.
- Kiểm tra nhanh chứng từ mua hàng, phiếu thu/chi, thanh toán nhà cung cấp, hóa đơn điện tử, đơn nghỉ phép, tạm ứng, công tác hoặc đề xuất nội dung và ngân sách quảng cáo.
- Xác nhận bằng sinh trắc học (Face ID, vân tay) và hỗ trợ xác minh hai bước cho các khoản duyệt quan trọng, tuân thủ nguyên tắc bốn mắt.
- Các hồ sơ cần đối chiếu nhiều trường phức tạp có nút "Mở trên web" để tiếp tục mượt mà trên trình duyệt.

2. Hội thoại Engage & thông báo đẩy
- Theo dõi và trả lời tin nhắn, bình luận khách hàng từ Zalo OA, Facebook Messenger, Instagram, WhatsApp, Telegram và Email ngay trên một hộp thư gọn nhẹ.
- Hiển thị rõ đồng hồ đếm ngược thời hạn trả lời (như cửa sổ tư vấn 48 giờ của Zalo OA hoặc 24 giờ của WhatsApp) để không lỡ tin nhắn gấp.
- Đồng nghiệp AI bán hàng (Dy) gợi ý câu trả lời nháp để bạn đọc lại, chỉnh sửa và tự bấm gửi. Ứng dụng không bao giờ tự động gửi tin thay bạn.
- Hỗ trợ thông báo đẩy cho hội thoại mới và đề xuất cần duyệt (trên Ludy Cloud).

3. Chụp chứng từ ngoại tuyến (gửi thẳng vào Tài chính)
- Chụp ảnh hóa đơn, biên lai hoặc chọn tệp từ thư viện ảnh (JPG, PNG, WEBP, PDF tối đa 25 MB) để gửi thẳng vào Chứng từ của công ty.
- Khi mất mạng hoặc sóng yếu, ảnh được lưu an toàn trong hàng đợi trên máy và tự động tải lại khi có kết nối mà không tạo bản trùng.
- Đồng nghiệp AI Tài chính (Ly) đọc chứng từ để lập đề xuất nháp vào hàng đợi Cần duyệt; con người luôn kiểm tra và duyệt chi cuối cùng.

4. Tra cứu khách & ghi chú nhanh
- Tìm nhanh khách hàng hoặc công ty theo tên, số điện thoại, email hoặc mã số thuế trước khi gọi điện.
- Xem ngay thông tin liên hệ, các cơ hội đang mở, hội thoại gần nhất và lưu ghi chú nhanh ngay sau cuộc trao đổi.
- Nhờ trợ lý AI Vy tóm tắt nháp các tương tác gần đây để nắm bối cảnh nhanh hơn (bản nháp tham khảo; toàn bộ tính năng tra cứu và ghi chú vẫn hoạt động đầy đủ ngay cả khi tắt AI).

AN TOÀN & QUYỀN KIỂM SOÁT CỦA CON NGƯỜI
- Đăng nhập bằng tài khoản DOS ID của doanh nghiệp bạn, lưu phiên an toàn trong Keychain / Keystore của thiết bị.
- Tự động khóa bằng Face ID, vân tay hoặc mật khẩu máy sau 60 giây ở chế độ nền; hỗ trợ xem lại dữ liệu đã lưu ở chế độ ngoại tuyến chỉ đọc.
- Quy trình cốt lõi hoạt động đầy đủ khi tắt AI. Con người luôn là người phê duyệt cuối cùng đối với tiền, tin nhắn gửi khách và ngân sách.

Lưu ý: Ứng dụng yêu cầu tổ chức của bạn đã có không gian làm việc Ludy (Ludy Cloud hoặc máy chủ doanh nghiệp riêng được cấu hình sẵn). Không hỗ trợ mua gói dịch vụ bên trong ứng dụng.
```

### What's New in 0.1.0 / Có gì mới ở bản 0.1.0 (`vi`)

```text
Ra mắt Ludy Mobile v0.1.0 dành cho chủ doanh nghiệp và nhân sự di chuyển:
- Cần duyệt: duyệt đề xuất Tài chính, Nhân sự, Mạng xã hội và Bán hàng với xác nhận sinh trắc học.
- Hội thoại Engage: trả lời khách đa kênh (Zalo OA, Messenger, Instagram, WhatsApp, Telegram, Email) kèm gợi ý nháp từ đồng nghiệp AI Dy và thông báo đẩy trên Ludy Cloud.
- Chụp chứng từ: chụp hóa đơn, biên lai vào Chứng từ với hàng đợi ngoại tuyến chống trùng, đồng nghiệp AI Ly đọc và lập đề xuất chờ duyệt.
- Tra cứu khách: tìm nhanh theo tên hoặc số điện thoại, xem cơ hội mở, hội thoại gần nhất, bản tóm tắt nháp từ Vy và lưu ghi chú nhanh.
```

---

## 3. English Metadata (`en`)

### App Name (<= 30 chars)
`Ludy` (4 chars)

### Subtitle (Apple App Store, <= 30 chars)
`Approvals, Inbox & Receipts` (27 chars)

### Short Description (Google Play, <= 80 chars)
`Mobile approvals, omnichannel inbox, receipt capture & contact lookup for SMEs.` (79 chars)

### Promotional Text (Apple App Store, <= 170 chars)
`Handle urgent work away from your desk: approve requests with biometrics, reply to Zalo OA & social messages with AI drafts, snap receipts offline, and look up contacts.` (169 chars)

### Keywords (Apple App Store, <= 100 chars)
`Ludy,approvals,accounting,receipt capture,CRM,Zalo OA,inbox,AI coworker,SME,business OS` (87 chars)

### Full Description (`en`)

```text
Ludy Mobile is the companion mobile app for business owners and teams running on Ludy Business OS. Designed for work away from your desk, it focuses on the four time-sensitive tasks best handled on a phone.

FOUR CORE CAPABILITIES IN v0.1.0:

1. Cross-App Approvals
- Review pending proposals and requests across Finance, HR, Social, and Sales & Ads in one queue.
- Inspect purchase and sales documents, cash/journal vouchers, supplier payouts, e-invoices, leave requests, salary advances, business trips, and ad/social proposals.
- Confirm decisions with device biometrics (Face ID, fingerprint) and two-step verification where required, respecting four-eyes approval controls.
- Complex multi-field items include a one-tap "Open on web" hand-off.

2. Engage Inbox & Native Push
- Reply to customer messages and comments across Zalo OA, Facebook Messenger, Instagram, WhatsApp, Telegram, and Email.
- Track live platform reply countdowns (such as Zalo OA's 48-hour advice window and WhatsApp's 24-hour window) right in the thread.
- Ask AI sales coworker Dy for a reply draft to review, edit, and send manually. Ludy never sends outbound customer messages automatically.
- Receive content-free native push notifications for new conversations and pending approvals (on Ludy Cloud).

3. Offline Receipt & Invoice Capture
- Snap a photo or pick a receipt/invoice from your library (JPG, PNG, WEBP, or PDF up to 25 MB) straight into Documents.
- Captures save safely to an on-device queue when offline or on weak signal and upload automatically with idempotency protection once reconnected.
- Finance AI coworker Ly reads the receipt and creates a draft proposal in Approvals; a human always verifies and approves spend.

4. Contact Lookup & Quick Notes
- Search contacts and companies by name, phone number, email, or tax code before or during a call.
- View contact info, open deals, and the latest conversation, and save quick notes right after a call.
- Ask Vy for a grounded draft summary of recent interactions (optional AI draft; lookup, open deals, and quick notes work in full even when AI is turned off).

SECURITY & HUMAN CONTROL
- Signs in exclusively via your organization's DOS ID account (OAuth 2.0 + PKCE in the system browser) and stores refresh tokens in iOS Keychain / Android Keystore.
- Auto-locks behind Face ID, fingerprint, or device passcode after 60 seconds in the background, with an offline read-only cache view for saved records.
- Core workflows operate with AI turned off, and humans always approve money, outbound messages, and budgets.

Note: Requires an existing Ludy workspace. No in-app subscriptions or purchases are sold inside this app.
```

### What's New in 0.1.0 (`en`)

```text
Initial release of Ludy Mobile v0.1.0:
- Approvals: review and decide Finance, HR, Social, and Sales & Ads proposals with biometric step-up.
- Engage Inbox: reply across Zalo OA, Messenger, Instagram, WhatsApp, Telegram, and Email with AI coworker Dy draft replies and Ludy Cloud push notifications.
- Receipt Capture: snap or pick receipts into Documents with an idempotent offline upload queue; Finance coworker Ly prepares draft proposals for human approval.
- Contacts Lookup: search by name, phone, email, or tax code, view open deals and latest thread, ask Vy for a draft summary, and save quick notes.
```

---

## 4. Screenshot Captions (`vi` and `en`, Phone 6.7" / 6.1" & Android)

| Screen | Vietnamese Caption (`vi`) | English Caption (`en`) |
| --- | --- | --- |
| **1. Approvals (`Cần duyệt`)** | Duyệt đề xuất chi tiền, nhân sự và quảng cáo bằng sinh trắc học | Approve finance, HR, and ad proposals with biometric confirmation |
| **2. Engage Inbox (`Hội thoại`)** | Trả lời khách Zalo OA & mạng xã hội với gợi ý nháp từ đồng nghiệp AI Dy | Reply on Zalo OA & social channels with AI coworker Dy draft replies |
| **3. Receipt Capture (`Chụp chứng từ`)** | Chụp hóa đơn mọi lúc, tự lưu hàng đợi khi mất mạng và gửi cho Ly đọc | Snap receipts anywhere with offline queue and Ly extraction into Approvals |
| **4. Contact Lookup (`Tra cứu khách`)** | Tra cứu khách trước cuộc gọi, xem cơ hội mở, tóm tắt của Vy và ghi chú nhanh | Look up contacts before a call with open deals, Vy summary, and quick notes |
| **5. Security & Lock (`Bảo mật`)** | Đăng nhập DOS ID an toàn, khóa tự động bằng Face ID và vân tay | Secure DOS ID sign-in with automatic Face ID and fingerprint lock |
