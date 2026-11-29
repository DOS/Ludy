# Hướng dẫn đăng ký ứng dụng đối tác sàn thương mại điện tử cho Ludy Cloud

Dành cho chủ sở hữu Ludy. Nói tiếng Việt, từng bước, theo thứ tự đã chọn: **Lazada, rồi TikTok Shop, rồi Shopee** (quyết định của chủ sở hữu ngày 2026-11-20 và 2026-11-21 trên [#2523](https://github.com/DOS/Ludy/issues/2523)). Đây là bản nháp do Kế toán viết, chủ sở hữu tự đăng ký bằng tài khoản của mình. Không ai thay chủ sở hữu tạo tài khoản, ký điều khoản hay gửi thư.

**Ngày soạn:** 2026-11-29. **Thiết kế liên quan:** [#5491](https://github.com/DOS/Ludy/issues/5491) (mỗi nền tảng có một ứng dụng của Ludy; người bán chỉ bấm "Cho phép" và đăng nhập). **Kế hoạch gốc:** [docs/plan/stock-and-marketplaces.md](../plan/stock-and-marketplaces.md) (mục 6 và mục 10).

## Cách đọc các dấu trong tài liệu này

Mỗi bước lấy từ một trang công khai đều ghi **đường dẫn và ngày đọc**. Mọi điều chưa kiểm chứng đều có dấu rõ.

- **[Đã đọc 2026-11-29]**: người soạn đã mở đúng trang chính thức của nền tảng (không đăng nhập, không gửi biểu mẫu) và đọc nội dung; ghi kèm ngày "cập nhật lần cuối" của trang nếu trang có.
- **[CHƯA XÁC MINH]**: không tìm thấy trên trang chính thức, hoặc chỉ thấy ở trang bên thứ ba, hoặc là suy luận. Phải kiểm lại trên màn hình thật khi bạn đăng ký, hoặc hỏi nền tảng.

Các trang của nền tảng thay đổi không báo trước. Khi màn hình thật khác với hướng dẫn, tin màn hình thật và ghi lại chỗ khác để cập nhật tài liệu này.

## Việc nào của ai

| Ai | Việc |
| --- | --- |
| **Chủ sở hữu** | Tự tạo tài khoản nhà phát triển trên từng sàn, nộp giấy tờ công ty, **ký điều khoản nhà phát triển** (người ký phải có quyền thay mặt công ty), khai địa chỉ callback, gửi hồ sơ duyệt, nhận khóa của ứng dụng. |
| **Người vận hành Ludy Cloud** (điều phối viên) | Đặt khóa vào cấu hình của Ludy Cloud đúng quy trình bàn giao bí mật ([quy trình](../contributing.md#production-secret-and-credential-steps)); bật sàn trong cấu hình; cho chủ sở hữu biết **địa chỉ công khai chính xác** của Ludy Cloud để khai callback. |
| **Kế toán viên (agent)** | Soạn tài liệu này và thư hỏi Lazada. Không tạo tài khoản, không ký, không gửi, không dùng khóa thật. |

**Tuyệt đối không dán khóa, mã bí mật hay ảnh chụp màn hình có khóa vào khung trò chuyện, issue, pull request hay email.** Khóa chỉ đi qua quy trình bàn giao bí mật (xem phần "Giá trị giao cho người vận hành" ở cuối).

## Tổng quan: ba sàn trong một bảng

| | Lazada (làm trước) | TikTok Shop (làm thứ hai) | Shopee (làm thứ ba) |
| --- | --- | --- | --- |
| Loại tài khoản cần chọn | Đối tác loại **Enterprises Commercial** (phần mềm bán cho người bán) | Nhà phát triển **ISV / nhà tích hợp hệ thống (SaaS)**, ứng dụng loại **Public** | Tài khoản **Third-party Partner Platform (ISV)**, ứng dụng loại **ERP System** |
| Cần doanh nghiệp có đăng ký | Có (giấy đăng ký kinh doanh có số đăng ký) | Có (chứng nhận doanh nghiệp) | Có, kèm sản phẩm đang chạy, địa chỉ HTTPS và tài khoản dùng thử cho Shopee kiểm tra |
| Thời gian duyệt (theo trang chính thức) | Duyệt tài khoản trong 3 ngày làm việc; duyệt nhóm ứng dụng 1 đến 2 ngày làm việc (trang cũ) | Đăng ký nhanh; duyệt tuân thủ và pháp lý "từ 3 tuần" (bắt buộc với Mỹ, Anh; tùy trường hợp với nơi khác) | Duyệt tài khoản ISV trong 10 ngày làm việc; duyệt Go Live trong 24 giờ |
| Địa chỉ callback phải khai | `<APP_URL>/marketplace/oauth/lazada/callback` | `<APP_URL>/marketplace/oauth/tiktok_shop/callback` | Khai **miền** của `<APP_URL>` (Redirect URL Domain); đường dẫn gọi lại là `<APP_URL>/marketplace/oauth/shopee/callback` |
| Điều có thể làm khó | Người bán ở Việt Nam phải **đăng ký dịch vụ trong Service Market** của Lazada trước khi cho phép (xem Bước 8 của Lazada) | Ứng dụng đang phát triển thì người bán thật **chưa cho phép được**; phải duyệt xong mới dùng | Người bán Việt Nam tự dùng ứng dụng riêng phải là Preferred hoặc Mall; ứng dụng của Ludy tránh được điều này |
| Khóa phải giao cho người vận hành | App Key, App Secret | App Key, App Secret, Service ID | Partner ID, Partner Key (bản Live) |

`<APP_URL>` là địa chỉ công khai HTTPS của Ludy Cloud, đúng như biến cấu hình `APP_URL`. **Hỏi người vận hành địa chỉ chính xác, đừng đoán.** Khai sai địa chỉ thì người bán bị chặn ở bước cuối với lỗi kiểu "callback không khớp".

## Chuẩn bị trước khi bắt đầu (dùng chung)

1. **Pháp nhân đứng tên đăng ký.** Tên và số đăng ký phải **khớp từng chữ** với giấy đăng ký kinh doanh. Bản scan rõ, có số đăng ký.
2. **Một email công việc riêng** cho từng sàn (email này là tên đăng nhập và thường không đổi được). Với Lazada và TikTok, **không dùng email hoặc số điện thoại đã đăng ký gian hàng bán hàng** trên chính sàn đó (xem lý do ở từng phần).
3. **Địa chỉ Ludy Cloud dạng HTTPS** đã chạy ổn định, để khai callback. Với Shopee, địa chỉ sản phẩm phải hỗ trợ TLS 1.2 trở lên và đạt điểm bảo mật "A" (xem phần Shopee).
4. **Người có quyền ký thay công ty** sẵn sàng đọc và ký điều khoản nhà phát triển.
5. Đọc điều khoản về **phí**: Lazada ghi rõ có thể thu phí với thông báo trước 7 ngày (xem Lazada, Bước 4). Chưa thấy trang đăng ký nào của ba sàn ghi mức phí.

---

## Phần 1. Lazada (Lazada ERP, làm trước)

Địa chỉ Open Platform: <https://open.lazada.com>. Trang tài liệu là trang chạy bằng script, mở bằng trình duyệt thường là xem được.

### Bước 1. Chọn đúng loại đối tác

Khi đăng ký phải chọn: **"Enterprises Commercial"** nếu ứng dụng bán như dịch vụ cho người bán (SaaS), hoặc "Enterprise/Personal Self-Developed" nếu chỉ dùng cho các gian hàng của chính bạn. **Ludy Cloud chọn "Enterprises Commercial".**
Nguồn: <https://open.lazada.com/apps/doc/doc?nodeId=29&docId=121098>, "Sign up for the open platform account", cập nhật 2026-06-23. **[Đã đọc 2026-11-29]**

### Bước 2. Tạo tài khoản Open Platform

1. Vào <https://open.lazada.com>, chọn **Sign up**, nhập email, họ tên, mật khẩu. Email này là email đăng nhập và **không tự đổi được** (muốn đổi phải gửi yêu cầu hỗ trợ). Ô "Full Name" **không được chứa "lazada"**. Mật khẩu **không được chứa** `!`, `<`, `>`.
2. Nhập mã xác minh gửi về email.
3. **Với loại Enterprises Commercial: email và số điện thoại phải chưa từng dùng để đăng ký gian hàng trên Lazada**, nếu không sẽ báo xung đột tài khoản khi đăng ký vai trò "Service Provider" sau này.

Nguồn: cùng trang ở Bước 1. **[Đã đọc 2026-11-29]**

### Bước 3. Điền thông tin cơ bản và gửi duyệt

Chọn nước đặt trụ sở công ty (Việt Nam). Điền **Legal Business Name**, **Business Registration Number**, **Name of Business Owner** đúng như giấy đăng ký, tải lên **bản sao giấy đăng ký kinh doanh có ghi số đăng ký**, điền địa chỉ công ty và thông tin liên hệ. Bấm hoàn tất để gửi. Lazada duyệt trong **3 ngày làm việc**; quá hạn thì gửi phiếu hỗ trợ.
Nguồn: <https://open.lazada.com/apps/doc/doc?nodeId=29&docId=121098>, cập nhật 2026-06-23. **[Đã đọc 2026-11-29]**

### Bước 4. Ký thỏa thuận nhà phát triển (chủ sở hữu tự đọc và ký)

Thỏa thuận ghi người đăng ký thay mặt một tổ chức phải khẳng định mình "có đủ quyền, năng lực và thẩm quyền ràng buộc tổ chức đó vào Điều khoản" (người ký là đại diện có quyền). Điều 3.2: Lazada có thể **thu phí và đặt thêm điều kiện, thông báo trước bằng văn bản 7 ngày**; không đồng ý thì có quyền chấm dứt (đọc đầy đủ điều khoản trước khi ký).
Nguồn: <https://open.lazada.com/apps/doc/doc?nodeId=29&docId=120731>, thỏa thuận nhà phát triển. **[Đã đọc 2026-11-29]** Mức phí thực tế: **[CHƯA XÁC MINH]** (không thấy trên trang nào).

### Bước 5. Xin duyệt nhóm ứng dụng (App category)

Trước khi tạo ứng dụng phải xin duyệt **nhóm ứng dụng**, nêu lý do kinh doanh và tài liệu: mô tả chức năng, tài liệu thiết kế, sơ đồ luồng dữ liệu. Nhóm quyết định ứng dụng được dùng nhóm API nào. Thường duyệt trong 1 đến 2 ngày làm việc. Tên nhóm phù hợp: nhóm ERP / phần mềm kế toán. **[CHƯA XÁC MINH] tên chính xác của nhóm trong bảng điều khiển hiện nay** (các bản sao cũ gọi là "ERP System"); chọn nhóm mô tả đúng phần mềm kế toán và kho cho người bán.
Nguồn: <https://open.lazada.com/apps/doc/doc?nodeId=29&docId=108149>, "General questions", cập nhật 2024-07-19 (trang cũ, thời gian duyệt có thể đã đổi). **[Đã đọc 2026-11-29]**

### Bước 6. Đăng ký ứng dụng và khai callback

Điền tên ứng dụng, logo và **callback URL = `<APP_URL>/marketplace/oauth/lazada/callback`**. Địa chỉ này phải **khớp đúng** địa chỉ dùng trong liên kết cho phép; lệch thì người bán thấy lỗi "Redirect uri does not match the callback URL of the APP".
Nguồn: <https://open.lazada.com/apps/doc/doc?nodeId=29&docId=108260>, mục lỗi Q4 và hướng dẫn ủy quyền. **[Đã đọc 2026-11-29]** Việc bắt buộc HTTPS: **[CHƯA XÁC MINH]** (cứ dùng HTTPS).

### Bước 7. Lấy App Key và App Secret

Trong App Console: Development, App Management, bấm **Manage** ở ứng dụng; **App Key** hiện ngay ở trang tổng quan, **App Secret** xem trong mục thông tin cơ bản (nút View). Giao cho người vận hành theo quy trình bàn giao bí mật, **không dán vào chat**.
Nguồn: bản sao hướng dẫn trên GitHub (bên thứ ba); trang chính thức chưa mở phần này. **[CHƯA XÁC MINH]** tên menu chính xác.

### Bước 8. Thử nghiệm, lên production và điều kiện Service Market (quan trọng)

Lazada có ba kiểu ủy quyền. Với tài khoản "Enterprises Commercial":

- Ứng dụng đang **thử nghiệm** dùng kiểu "cho người dùng đăng nhập ủy quyền" (ALA) nên người bán ủy quyền thẳng.
- Khi ứng dụng **lên production**, kiểu ủy quyền chuyển sang **"cho người đăng ký dịch vụ ủy quyền" (ASA)** và **không quay lại được**. **Với người bán trong nước (gồm người bán Việt Nam trên lazada.vn), người bán phải đăng ký dịch vụ của ứng dụng trong Lazada Service Market trước khi hoàn tất ủy quyền.**
- Với ASA, **thời hạn access token gắn với thời hạn đăng ký dịch vụ** và Lazada ghi rằng **refresh token sinh ra từ ủy quyền đăng ký của người bán trong nước "không dùng được"**.

Nguồn: <https://open.lazada.com/apps/doc/doc?nodeId=29&docId=108260>, "Overview of Authorization Policies" và "Subscription Authorization App Authorization Process (ASA)". **[Đã đọc 2026-11-29]**

**Điều chưa biết và phải hỏi Lazada (thư ở [Thư hỏi Lazada Partner Support](./lazada-partner-support-letter.md)):** công ty ở Việt Nam có được đăng dịch vụ (miễn phí hoặc có phí) trong Service Market cho người bán Việt Nam không, và thiết kế làm mới token của Ludy có dùng được với ASA không. **[CHƯA XÁC MINH]** (một đoạn tìm kiếm cho biết chỉ một số nước được đăng dịch vụ có phí; chưa mở được trang gốc).

### Bước 9. Duyệt bảo mật khi cần dữ liệu không che

Theo mặc định Lazada **che** dữ liệu nhạy cảm theo chính sách phân loại dữ liệu của họ. Theo bản đọc ngày 2026-11-21 trên [#2522](https://github.com/DOS/Ludy/issues/2522#issuecomment-7058540099) (trang "Request sensitive data access", cập nhật 2024-07-19), các loại bị che mặc định gồm chi tiết đơn hàng và dòng hàng, tên và liên hệ người mua, bảng kê tài chính và giao dịch; trang đó chưa nói việc che làm thay đổi số tiền hay mã nào. Muốn xem dữ liệu không che phải qua quy trình DataMoat (trang 108231 liệt kê các bước): biểu mẫu kiến trúc ứng dụng (cổng, sơ đồ luồng dữ liệu, môi trường lưu trữ), tích hợp DataMoat, kiểm thử xâm nhập, đánh giá lỗ hổng, xác minh. Hướng dẫn bảo mật yêu cầu kiến trúc 3 tầng, và nói một **script nền tự lấy dữ liệu từ Lazada API về cơ sở dữ liệu ERP/OMS/CRM có sẵn thì chính hệ thống đó nằm trong phạm vi duyệt bảo mật**.
Nguồn: <https://open.lazada.com/apps/doc/doc?nodeId=29&docId=108231> (cập nhật 2024-07-19) và <https://open.lazada.com/apps/doc/doc?nodeId=29&docId=118115> (cập nhật 2026-11-13). **[Đã đọc 2026-11-29]** Danh mục dữ liệu bị che: **[Đã đọc 2026-11-21]** (bản đọc trên #2522, không đọc lại hôm nay).
**[CHƯA XÁC MINH]:** việc đánh giá lại hằng năm (không thấy trên hai trang này); ứng dụng chỉ đọc dữ liệu đã che có phải duyệt không; mức che làm thay đổi số tiền hay mã nào chưa rõ. Câu hỏi nằm trong thư.

### Bước 10. Giao khóa và bật sàn

Giao **App Key** và **App Secret** (xem phần cuối) và nhờ người vận hành thêm `lazada` vào danh sách sàn của Ludy Cloud.

---

## Phần 2. TikTok Shop (ISV, làm thứ hai)

Trung tâm đối tác (Partner Center) ngoài Mỹ: <https://partner.tiktokshop.com>. Việt Nam không thuộc Mỹ nên dùng trang "Global/ROW" (suy ra từ bảng miền theo thị trường của trang onboarding; **[CHƯA XÁC MINH]** bằng màn hình thật).

### Bước 1. Biết mình thuộc loại nào

Ludy Cloud là **"nhà tích hợp hệ thống thương mại điện tử / nhà phát triển SaaS"**: tạo ứng dụng **Public**, được tin cậy lưu token truy cập và token làm mới của người bán. Người bán tự làm tích hợp cho gian hàng của mình là loại "seller developer" (ứng dụng Custom), **không phải** loại của Ludy Cloud.
Nguồn: <https://partner.tiktokshop.com/docv2/page/tts-developer-types>. **[Đã đọc 2026-11-29]**

### Bước 2. Tạo tài khoản Partner Center (đúng email)

Vào <https://partner.tiktokshop.com/account/sign-up> (không dùng VPN ở Mỹ, vì sẽ bị chuyển sang trang Mỹ). **Muốn đăng ký là ISV thì không dùng email của tài khoản gian hàng TikTok Shop**; nếu dùng email gian hàng, hệ thống coi bạn là người bán và chỉ cho đăng ký kiểu seller developer.
Nguồn: <https://partner.tiktokshop.com/docv2/page/developer-onboarding>. **[Đã đọc 2026-11-29]**

### Bước 3. Đăng ký nhà phát triển (ISV) bằng tài khoản chính

Dùng **tài khoản chính** (main account) để điền và nộp hồ sơ. Chọn **"For app developers (ISV)"**, bấm Start Business. Chọn vùng đăng ký (khớp với chứng nhận doanh nghiệp), **thị trường mục tiêu** (doanh nghiệp đặt tại Việt Nam, tức "đối tác địa phương", chọn **chỉ Việt Nam**) và nhóm kinh doanh. Điền tên công ty, liên hệ, tải **chứng nhận doanh nghiệp và thông tin đăng ký**, rồi Submit. Xem tiến độ ở My Account, My category & market.
Nguồn: <https://partner.tiktokshop.com/docv2/page/developer-onboarding>. **[Đã đọc 2026-11-29]**
**[CHƯA XÁC MINH]:** danh sách giấy tờ cụ thể ngoài "chứng nhận doanh nghiệp và thông tin đăng ký"; ai ký điều khoản nhà phát triển (cứ để người đại diện có quyền ký).

### Bước 4. Bắt đầu duyệt tuân thủ và pháp lý sớm

Duyệt tuân thủ và pháp lý **mất từ 3 tuần trở lên**; bắt buộc với đối tác Mỹ và Anh, **tùy trường hợp với nơi khác**. Nên bắt đầu ngay sau khi đăng ký để chạy song song với phát triển. Liên hệ nhóm quản lý phát triển đối tác (Partner Development & Management) cho thị trường "Other" để xin bảng câu hỏi thẩm định; **địa chỉ email của nhóm này được công bố ở chính trang trên, mục Step 3** (không chép lại ở đây để tránh nhầm với dữ liệu cá nhân). Đây là việc của chủ sở hữu, hoặc hỏi người quản lý đối tác nếu đã có.
Nguồn: <https://partner.tiktokshop.com/docv2/page/developer-onboarding>, Bước 3. **[Đã đọc 2026-11-29]** Thời gian cho Việt Nam: **[CHƯA XÁC MINH]**.

### Bước 5. Tạo ứng dụng Public

Trong Partner Center: **App & Service**, **Create app & service**. Chọn **Public**; nhóm dịch vụ là **Connector** (nhóm cho tích hợp nối TikTok Shop với hệ thống bên ngoài như ERP, OMS, WMS); chọn **Market = Việt Nam** và **Seller type = Local**; bật **Enable API**; khai **Redirect URL = `<APP_URL>/marketplace/oauth/tiktok_shop/callback`**. Webhook URL chưa cần ở bước này (Ludy kiểm tra đơn hàng định kỳ trước; nhận đẩy thông báo là phần sau).
Nguồn: <https://partner.tiktokshop.com/docv2/page/create-your-app>. **[Đã đọc 2026-11-29]**
Lưu ý của trang: **không đổi được nhóm dịch vụ sau này** (nguồn thứ ba, **[CHƯA XÁC MINH]**); ứng dụng tạo khi chưa có chứng nhận thì **chưa phát hành được** (trang onboarding, đã đọc).

### Bước 6. Lấy App Key, App Secret, Service ID

Partner Center, App & Service, chọn ứng dụng, mục **App credentials / Basic information**: **App Key** (mã công khai), **App Secret** (chỉ lưu phía máy chủ, không để lộ ở trình duyệt, ảnh chụp, log), **Service ID** (dùng dựng liên kết cho phép). Giao cả ba cho người vận hành theo quy trình bàn giao bí mật.
Nguồn: <https://partner.tiktokshop.com/docv2/page/create-your-app>, mục App credentials. **[Đã đọc 2026-11-29]**

### Bước 7. Thử nghiệm trong Development Shop

Ứng dụng Public **phải thử xong** trong Development Shop (sandbox) trước khi phát hành, bằng tài khoản người bán thử tạo trong Development Shop. Trong lúc ứng dụng đang phát triển, **người bán thật không ủy quyền được**.
Nguồn: <https://partner.tiktokshop.com/docv2/page/app-development-overview> và <https://partner.tiktokshop.com/docv2/page/seller-authorization-guide>. **[Đã đọc 2026-11-29]**

### Bước 8. Các lần duyệt trước khi phát hành (ứng dụng Public)

Theo thứ tự: duyệt đăng ký (registration review), duyệt nội dung niêm yết theo từng ngôn ngữ hoặc thị trường, duyệt ứng dụng (app review), duyệt tuân thủ và pháp lý khi cần, rồi niêm yết ở App and Service Store. Có thể cần **bảng yêu cầu ứng dụng (ARD)**: xin mẫu mới nhất từ người quản lý đối tác hoặc qua hỗ trợ của Partner Center. Thời gian từng lần duyệt: **[CHƯA XÁC MINH]** (chưa thấy trang ghi số ngày).
Nguồn: <https://partner.tiktokshop.com/docv2/page/app-development-overview>. **[Đã đọc 2026-11-29]**

### Bước 9. Liên kết cho phép của người bán

Liên kết có dạng `https://services.tiktokshop.com/open/authorize?service_id=<Service ID>` (thị trường ngoài Mỹ). Mã trả về chỉ sống **30 phút, dùng một lần**. Token truy cập mặc định **7 ngày**; làm mới qua `auth.tiktok-shops.com`. Người bán có thể thu hồi ủy quyền ở Seller Center, App Store, "My apps and incidents"; trước khi hết hạn ủy quyền 30 ngày có webhook nhắc.
Nguồn: <https://partner.tiktokshop.com/docv2/page/authorization-overview-202407> và <https://partner.tiktokshop.com/docv2/page/seller-authorization-guide>. **[Đã đọc 2026-11-29]**

### Bước 10. Giao khóa và bật sàn

Giao **App Key, App Secret, Service ID** (xem phần cuối) và nhờ người vận hành thêm `tiktok_shop` vào danh sách sàn.

---

## Phần 3. Shopee (ERP, làm thứ ba)

Địa chỉ: <https://open.shopee.com>. Trang tài liệu là trang chạy bằng script; mở bằng trình duyệt thường là đọc được.

### Bước 1. Chọn đúng loại tài khoản

Có ba loại: Individual Seller, Registered Business Seller (chỉ phục vụ **chính gian hàng của mình**) và **Third-party Partner Platform (ISV)** dành cho doanh nghiệp đăng ký cung cấp dịch vụ cho người bán. **Ludy Cloud chọn ISV.** Loại ứng dụng **"ERP System"** chỉ tài khoản ISV tạo được.
Nguồn: <https://open.shopee.com/developer-guide/12> (cập nhật 2026-09-10) và <https://open.shopee.com/developer-guide/14> (cập nhật 2025-04-24). **[Đã đọc 2026-11-29]**

### Bước 2. Điều kiện của tài khoản ISV

- Là doanh nghiệp có đăng ký, nộp **giấy tờ kinh doanh hợp lệ**.
- **Sản phẩm đang chạy**, có tích hợp thương mại điện tử nhận biết được qua **tài khoản dùng thử** bạn cung cấp.
- Không có hoạt động đáng ngờ (bán tài khoản xuyên biên giới, trích thông tin niêm yết để giao dịch ngoài Shopee). Xem Platform Partner Rules.
- Nộp **địa chỉ sản phẩm đang chạy** và **đăng nhập dùng thử**, bật hết tính năng cho Shopee kiểm thử.
- Địa chỉ sản phẩm phải dùng **HTTPS**, hỗ trợ **TLS 1.2 trở lên** và đạt điểm bảo mật **"A"**.

Nguồn: <https://open.shopee.com/developer-guide/12>, mục 3.2. **[Đã đọc 2026-11-29]** Điều kiện riêng cho người bán Việt Nam tự dùng ứng dụng riêng (phải là **Preferred hoặc Mall**) cũng ghi trên trang này: đó là lý do Ludy cần ứng dụng đối tác của chính mình.

### Bước 3. Tạo tài khoản và gửi hồ sơ

Từ trang chủ Open Platform: Log In, Sign Up, nhập email (**không đổi được sau khi đăng ký**), nhập mã xác minh, đặt mật khẩu. Vào Console, App Management, App List, chọn loại tài khoản **Third-party Partner Platform**, điền Business Information và Services Information, bấm Submit. **Duyệt ISV trong 10 ngày làm việc** (ở Indonesia là 14); kết quả gửi về email; nếu bị từ chối, lý do có trong email hoặc ở trang Profile.
Nguồn: <https://open.shopee.com/developer-guide/12>, mục 1, 4 và 4.3. **[Đã đọc 2026-11-29]** Ai ký điều khoản nhà phát triển và mức phí: **[CHƯA XÁC MINH]** (không thấy trên trang).

### Bước 4. Tạo ứng dụng ERP System, thử nghiệm, Go Live

Sau khi tài khoản được duyệt: Console, **Create App**, chọn **ERP System** (quyền API: tất cả API trừ Chat API và Ads API), điền tên, mô tả, logo. Tạo xong có **Test Partner ID và Test Key**, chỉ dùng ở sandbox. Thử xong, chọn ứng dụng ở App List rồi **Go Live**, điền thông tin; **duyệt trong 24 giờ sau khi nộp**; sau đó thấy **Live Partner ID và Live Key** ở mục App Key. Chỉ ứng dụng ở trạng thái **Online** mới được người bán ủy quyền trên production.
Nguồn: <https://open.shopee.com/developer-guide/14>. **[Đã đọc 2026-11-29]**
**[CHƯA XÁC MINH]:** nội dung trang Go Live (biểu mẫu cụ thể, có yêu cầu IP cố định của máy chủ hay không; một số nguồn thứ ba nói có danh sách IP cho phép và phải xác nhận lại sau mỗi 90 ngày).

### Bước 5. Khai miền callback (Redirect URL Domain)

Mỗi ứng dụng phải khai **Test Redirect URL Domain** và **Live Redirect URL Domain** trong Console. Miền của địa chỉ gọi lại phải khớp; lệch thì Shopee báo "The domain of redirect_uri is not consistent with the Redirect URL Domain declared in console". Khai **miền của `<APP_URL>`** (đường dẫn gọi lại của Ludy là `/marketplace/oauth/shopee/callback`).
Nguồn: <https://open.shopee.com/developer-guide/20>, "Authorization and Authentication", cập nhật 2026-07-23. **[Đã đọc 2026-11-29]**

### Bước 6. Cách người bán ủy quyền (điều cần biết cho thiết kế)

Trang chính thức mô tả cách tạo liên kết ủy quyền **mới**: địa chỉ cố định `https://open.shopee.com/auth` với `partner_id`, `auth_type=seller`, `redirect_uri`, `response_type=code`, và `state` tùy chọn được **trả nguyên** về `redirect_uri`. Sau khi người bán xác nhận, Shopee chuyển về `redirect_uri` kèm `code` (dùng một lần, **hết hạn sau 10 phút**) và `shop_id` (hoặc `main_account_id` nếu ủy quyền từ tài khoản chính). Người bán chọn thời hạn ủy quyền, **tối đa 365 ngày**; token truy cập sống **4 giờ**, token làm mới **30 ngày**.
Nguồn: <https://open.shopee.com/developer-guide/20>. **[Đã đọc 2026-11-29]**
**Hướng thiết kế đã chọn cho Ludy** (Kế toán trưởng, ngày 2026-11-29, trên [#5491](https://github.com/DOS/Ludy/issues/5491)): dùng địa chỉ mới này, nên máy chủ Ludy **không cần giữ bí mật nào** để dựng liên kết; `state` là tham số thật; `shop_id` lấy từ địa chỉ trả về; nếu chỉ có `main_account_id` thì Ludy yêu cầu người bán ủy quyền lại bằng **tài khoản gian hàng** (shop account). Ký địa chỉ cũ phía máy chủ chỉ là phương án dự phòng, dùng nếu kiểm tra thật ([#2522](https://github.com/DOS/Ludy/issues/2522)) cho thấy cần chữ ký.
**[CHƯA XÁC MINH]:** trang còn một dòng ghi chú về chữ ký ("timestamp dùng để tính sign chỉ có hiệu lực 5 phút") dù bảng tham số của liên kết mới **không** có `sign`; chưa biết liên kết mới có cần chữ ký trên môi trường thật không. Cần kiểm tra thật khi có ứng dụng ([#2522](https://github.com/DOS/Ludy/issues/2522)).

### Bước 7. Giao khóa và bật sàn

Giao **Live Partner ID** và **Live Key** (xem phần cuối) và nhờ người vận hành thêm `shopee` vào danh sách sàn.

---

## Giá trị giao cho người vận hành (theo quy trình bàn giao bí mật)

Người vận hành đặt các giá trị này thành **biến môi trường của deployment**, không bao giờ ở kho mã, trình duyệt hay dữ liệu của khách. Tên biến theo thiết kế đã duyệt của [#5491](https://github.com/DOS/Ludy/issues/5491); tính năng đang được xây theo các lát cắt, nên **kiểm tra lại tên biến thật** trong cấu hình khi tính năng đã phát hành.

| Sàn | Giá trị | Biến môi trường | Ghi chú |
| --- | --- | --- | --- |
| Lazada | App Key | `MARKETPLACE_LAZADA_APP_KEY` | công khai nhưng vẫn không dán vào chat |
| Lazada | App Secret | `MARKETPLACE_LAZADA_APP_SECRET` | **bí mật** |
| TikTok Shop | App Key | `MARKETPLACE_TIKTOK_APP_KEY` | |
| TikTok Shop | App Secret | `MARKETPLACE_TIKTOK_APP_SECRET` | **bí mật** |
| TikTok Shop | Service ID | `MARKETPLACE_TIKTOK_SERVICE_ID` | dùng dựng liên kết cho phép |
| Shopee | Live Partner ID | `MARKETPLACE_SHOPEE_PARTNER_ID` | |
| Shopee | Live Partner Key | `MARKETPLACE_SHOPEE_PARTNER_KEY` | **bí mật** |

Sàn chỉ hiện ở Ludy khi tên sàn nằm trong `MARKETPLACE_PROVIDERS` (`lazada`, `tiktok_shop`, `shopee`) và cặp khóa đã đặt đủ; thiếu một trong hai thì Ludy từ chối khi khởi động. Quy trình: chủ sở hữu duyệt danh sách bước trong khung trò chuyện của điều phối viên, điều phối viên chạy đúng danh sách đó và dừng ở lỗi đầu tiên; **không đại lý hay người nào khác chạy bước có khóa**. Xem [quy trình bàn giao bí mật](../contributing.md#production-secret-and-credential-steps).

## Việc chưa biết, ai trả lời

| Câu hỏi | Ai trả lời |
| --- | --- |
| Lazada: công ty Việt Nam có đăng dịch vụ trong Service Market cho người bán Việt Nam được không; có phí không; token làm mới với ASA | Lazada Partner Support (thư soạn sẵn) |
| Lazada: bản cài đặt tự chủ gọi API có bị coi là "ERP, CRM hoặc OMS gọi từ máy chủ" bị cấm đối với ứng dụng nội bộ không. Câu này có ở bản khảo sát ngày 2026-11-03 của kế hoạch nhưng **không tìm thấy trên trang chính thức ngày 2026-11-29**; hướng dẫn bảo mật ngày 2026-11-13 đặt script như vậy **vào phạm vi duyệt bảo mật**, không nói cấm | Lazada Partner Support |
| Lazada: ứng dụng dùng chung nhiều người bán có phải qua duyệt bảo mật; có đánh giá lại hằng năm không | Lazada Partner Support |
| TikTok: giấy tờ cụ thể, thời gian duyệt tuân thủ và duyệt ứng dụng cho Việt Nam | Người quản lý đối tác, hoặc nhóm Partner Development & Management (địa chỉ ở trang onboarding, Bước 4 của phần TikTok) |
| Shopee: liên kết ủy quyền mới có cần `sign`; nội dung trang Go Live (có yêu cầu IP cố định không) | Kiểm tra thật khi đăng ký ([#2522](https://github.com/DOS/Ludy/issues/2522)) và phiếu hỗ trợ Shopee |
| Phí đăng ký, phí dịch vụ của cả ba sàn | Từng sàn; chưa thấy ghi trên trang nào |

## Các trang đã đọc (ngày 2026-11-29, không đăng nhập)

Lazada: docId 121098 (đăng ký tài khoản, cập nhật 2026-06-23), 108149 (câu hỏi chung, 2024-07-19), 108260 (ủy quyền), 108231 (mở dữ liệu không che, 2024-07-19), 118115 (hướng dẫn bảo mật, 2026-11-13), 120731 (thỏa thuận nhà phát triển), tất cả dạng `https://open.lazada.com/apps/doc/doc?nodeId=29&docId=<số>`. TikTok Shop: `tts-developer-types`, `developer-onboarding`, `create-your-app`, `app-development-overview`, `authorization-overview-202407`, `seller-authorization-guide`, dạng `https://partner.tiktokshop.com/docv2/page/<tên>`. Shopee: `developer-guide/12` (đăng ký tài khoản, 2026-09-10), `14` (quản lý ứng dụng, 2025-04-24), `20` (ủy quyền, 2026-07-23), dạng `https://open.shopee.com/developer-guide/<số>`.

Mọi mục ở trên chỉ là nội dung chữ của trang công khai; không có gì được gửi, bấm "đăng ký" hay tạo tài khoản trong lúc soạn.
