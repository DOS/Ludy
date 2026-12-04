# Danh sách việc của chủ sở hữu để bật các tích hợp mới

Dành cho chủ sở hữu Ludy, người không viết code. Tài liệu này gom **mọi bước chỉ người làm được** (tạo tài khoản, ký, gửi thư, giữ giấy tờ) để bật hai nhóm tính năng mới: nguồn giao dịch ngân hàng SePay ([#5492](https://github.com/DOS/Ludy/issues/5492)) và ba ứng dụng đối tác sàn thương mại điện tử Lazada, TikTok Shop, Shopee ([#5491](https://github.com/DOS/Ludy/issues/5491)). Không bước nào cần gõ lệnh hay sửa code.

**Ngày soạn:** 2026-12-04, bản nháp do Kế toán viết. **Chưa gửi gì, chưa tạo tài khoản nào, chưa ký gì, chưa thử thao tác nào trên trang thật.** Các thông tin về sàn và nhà cung cấp lấy từ tài liệu đã có, đọc từ trang công khai ngày 2026-11-29 và 2026-11-30; những chỗ chưa chắc đều có dấu **chưa xác minh**.

## Đọc trong một phút

Có năm bước. Mỗi bước là một mục riêng bên dưới, cùng một khuôn: **mở khóa gì, đến đâu, chuẩn bị gì, tốn gì, không dán gì vào chat, nếu bỏ qua thì sao, ai làm tiếp theo.**

| # | Bước | Mở khóa | Tốn gì | Người làm tiếp theo |
| --- | --- | --- | --- | --- |
| 1 | Thư hỏi SePay, rồi mã thử SePay qua khung nhập an toàn | Nguồn giao dịch ngân hàng thứ hai | Một email; môi trường thử chưa thấy ghi phí | Chủ sở hữu, rồi điều phối viên |
| 2 | Đăng ký ba ứng dụng đối tác và khai địa chỉ gọi lại | Người bán chỉ bấm "Cho phép" | Vài tuần; phí chưa rõ | Chủ sở hữu, rồi điều phối viên |
| 3 | Kiểm tra thật trên sàn | Biết sàn có đúng như Ludy giả định không, trước khi bật cho người bán thật | Có thể thuê một máy thử (tiền mới, bạn duyệt) | Điều phối viên, chủ sở hữu giúp ở bước ủy quyền |
| 4 | Thư hỏi Lazada Partner Support | Tránh đi hết đăng ký Lazada rồi mới biết hướng đi không chạy | Một email | Chủ sở hữu |
| 5 | Tùy chọn, để sau: tài khoản thử Casso và thư hỏi Casso | Nguồn giao dịch ngân hàng thứ ba | Casso tính phí từ ngày thứ 15 | Chủ sở hữu |

**Đề xuất thứ tự (lý do: thư không tốn tiền, và các bên trả lời mất nhiều ngày):** gửi thư SePay (bước 1a) và thư Lazada (bước 4) cùng một ngày, ngay khi có email công ty và tài khoản Lazada; bắt đầu hồ sơ TikTok Shop sớm vì duyệt tuân thủ và pháp lý **từ 3 tuần**. Bước 5 để sau cùng.

## Quy tắc chung: không dán gì vào chat

- **Không dán khóa, mã bí mật, mã API, mật khẩu, mã xác minh, hay ảnh chụp màn hình có chúng** vào khung trò chuyện, issue, pull request hay email, kể cả khi ai đó (hoặc một đại lý) nhờ. Một mã đã lộ là phải tạo lại.
- **Mã đi đường nào:**
  - **Mã thử SePay:** điều phối viên mở một **khung nhập an toàn** trên màn hình của bạn. Bạn gõ hoặc dán mã **chỉ vào khung đó**. Khung không đi qua khung trò chuyện và đại lý không đọc được giá trị.
  - **Khóa của ứng dụng đối tác (App Key, App Secret, Service ID, Partner ID, Partner Key):** điều phối viên hiện **danh sách bước cụ thể** trong khung trò chuyện của chính điều phối viên. Bạn đọc, và nếu đồng ý thì nói đồng ý **ngay trong khung đó**. Đồng ý ở nơi khác (issue, tin nhắn lại, ghi chú) **không có giá trị**; mỗi lần đồng ý chỉ cho đúng một lần chạy. Điều phối viên làm đúng danh sách đã hiện và dừng ở lỗi đầu tiên. Chi tiết nội bộ: [quy trình bàn giao bí mật](../contributing.md#production-secret-and-credential-steps).
  - Nếu cách nào ở trên không dùng được trong một tình huống cụ thể, điều phối viên sẽ chỉ cách khác. **Cách đó cũng không qua chat.** Việc chọn cách nào là của điều phối viên; mục "Còn chưa xác minh" ghi điều này.
- **Không ai thay bạn** tạo tài khoản, ký điều khoản, trả tiền hay gửi thư. Kế toán viết sẵn bản nháp; bạn đọc, sửa và gửi từ tài khoản của mình.
- Các trang của SePay và của các sàn thay đổi không báo trước. Khi màn hình thật khác với tài liệu này, tin màn hình thật rồi báo điều phối viên để cập nhật tài liệu.

---

## Bước 1. SePay: thư hỏi và mã thử

### Mở khóa gì

SePay là nguồn giao dịch ngân hàng thứ hai (sau Tingee): giao dịch ngân hàng tự về Ludy, không phải tải sao kê mỗi tháng. Mỗi công ty tự tạo mã của chính mình trong trang SePay của mình, nên **Ludy không ký hợp đồng và không trả tiền gì cho SePay**; quyết định này đã chốt ở [#5492](https://github.com/DOS/Ludy/issues/5492#issuecomment-7260214166). Mã nguồn đã viết xong và đang **tắt**. Hai việc dưới đây là phần của người, và chúng mở đường để bật cho một công ty thật.

### 1a. Gửi thư hỏi SePay bằng văn bản

- **Đến đâu:** email công ty của bạn, gửi tới bộ phận hỗ trợ của SePay (địa chỉ có trên trang liên hệ của SePay). Bản thư nháp tiếng Việt có sẵn trong [bình luận này trên #5492](https://github.com/DOS/Ludy/issues/5492#issuecomment-7260209894), ở đoạn "Draft letter to SePay". Điền tên người gửi, công ty, điện thoại ở cuối thư.
- **Thư hỏi gì:** người bán có được đưa mã API và webhook của chính mình cho phần mềm bên thứ ba như Ludy mà không cần SePay ký gì riêng với chủ phần mềm không; mã API làm được những gì ngoài việc đọc giao dịch; giới hạn số lần gọi; mã tham chiếu của giao dịch có luôn là mã của ngân hàng không.
- **Chuẩn bị:** một địa chỉ email của công ty; tên và số điện thoại người ký thư.
- **Tốn gì và bao lâu:** một email. SePay trả lời sau bao lâu thì chưa biết.
- **KHÔNG dán vào chat hay vào thư:** mã API, khóa bí mật, số tài khoản ngân hàng đầy đủ, mật khẩu internet banking.
- **Nếu bỏ qua:** lõi Ludy vẫn chạy, nhưng **không nên bật SePay cho người bán thật**, vì điều khoản của SePay không nói thẳng việc đưa mã cho phần mềm bên thứ ba. Chạy thử trong môi trường thử vẫn làm được. Tingee và nhập sao kê vẫn dùng bình thường.
- **Ai làm tiếp theo:** bạn gửi thư và giữ câu trả lời bằng văn bản; điều phối viên đăng câu trả lời lên [#5492](https://github.com/DOS/Ludy/issues/5492).

### 1b. Tạo tài khoản thử SePay và mã thử, nhập qua khung nhập an toàn

- **Đến đâu:** trang SePay, tạo một **tài khoản thử** (môi trường thử, không có tiền thật), vào **Cấu hình Công ty**, mục **API Access**, tạo một mã (token) **chỉ dùng cho việc thử này**. Mã của SePay **không chia quyền**: nó làm được nhiều hơn việc đọc, nên **tuyệt đối không dùng mã của tài khoản thật** cho bước này.
- **Chuẩn bị:** email công việc để đăng ký tài khoản thử. Nếu SePay đòi một ngân hàng thử, làm theo hướng dẫn trên màn hình.
- **Tốn gì và bao lâu:** chưa thấy trang nào ghi phí môi trường thử. Khi dùng thật: gói miễn phí có 50 giao dịch đến mỗi tháng và đã gồm API và webhook; gói tính tiền từ khoảng 120.000 đồng mỗi tháng; gói SHOP (99.000 đồng) **không có API**, đừng chọn. Đọc ngày 2026-11-29, bảng giá có thể đã đổi; người bán tự trả cho SePay, Ludy không trả.
- **KHÔNG dán vào chat:** mã thử (token) và khóa bí mật của webhook, cả ảnh chụp màn hình có chúng. **Chỉ nhập vào khung nhập an toàn** mà điều phối viên mở cho bạn.
- **Nếu bỏ qua:** không kiểm tra được các điểm còn nghi ngờ (ví dụ mã tham chiếu có khớp với sao kê ngân hàng thật không), nên SePay chưa được mở cho công ty thật.
- **Ai làm tiếp theo:** điều phối viên mở khung nhập an toàn, rồi chạy lượt kiểm tra trên máy thử theo [sepay-uat-check.md](../runbooks/sepay-uat-check.md), ghi kết quả lên [#5492](https://github.com/DOS/Ludy/issues/5492) và mở một việc cho mỗi phát hiện làm đổi thiết kế. **Kế toán viên** ([#61](https://github.com/DOS/Ludy/issues/61)) xem các dòng giao dịch Ludy ghi có đúng không: bạn đưa kế toán viên tập tin sao kê thật của từng ngân hàng đang dùng; tập tin ở lại với bạn hoặc kế toán viên, không đưa vào Ludy hay vào issue.

---

## Bước 2. Đăng ký ba ứng dụng đối tác và khai địa chỉ gọi lại

### Mở khóa gì

Mỗi sàn có **một ứng dụng của chính Ludy**. Người bán chỉ bấm "Cho phép" và đăng nhập sàn, không phải tự tạo ứng dụng hay nhập mã gì. Không có bước này thì người bán chỉ còn cách tự đăng ký ứng dụng riêng, rất khó (Shopee đòi người bán Việt Nam phải là Preferred hoặc Mall). Theo dõi ở [#2523](https://github.com/DOS/Ludy/issues/2523). Từng bước chi tiết, có dẫn trang gốc và ngày đọc, nằm trong [hướng dẫn đăng ký](./marketplace-partner-registration.vi.md); mục này chỉ nhắc cái bạn cần chuẩn bị và hậu quả.

**Thứ tự đã chọn** (bạn quyết ngày 2026-11-20 và 2026-11-21 trên [#2523](https://github.com/DOS/Ludy/issues/2523)): Lazada, rồi TikTok Shop, rồi Shopee.

### Chuẩn bị chung cho cả ba

- **Pháp nhân đứng tên đăng ký.** Tên và số đăng ký phải khớp từng chữ với giấy đăng ký kinh doanh. Cần bản scan rõ, có số đăng ký.
- **Một email công việc riêng cho từng sàn.** Email này là tên đăng nhập và thường không đổi được. Với Lazada và TikTok Shop, **không dùng email hay số điện thoại đã đăng ký gian hàng bán hàng** trên chính sàn đó, nếu không sẽ bị coi là người bán chứ không phải nhà phát triển.
- **Người có quyền ký thay công ty**, sẵn sàng đọc và ký điều khoản nhà phát triển.
- **Địa chỉ công khai của Ludy Cloud** (dạng HTTPS), do điều phối viên cho biết. **Hỏi điều phối viên địa chỉ chính xác, đừng đoán.** Khai sai là người bán bị chặn ở bước cuối với lỗi kiểu "callback không khớp".

### Hai loại địa chỉ gọi lại, đừng lẫn

Mỗi ứng dụng cần khai **hai thứ khác nhau**, cả hai do điều phối viên cho biết chính xác (hai địa chỉ có thể nằm trên hai máy chủ khác nhau, phần giao diện và phần xử lý):

1. **Địa chỉ trả người bán về sau khi bấm "Cho phép"**, khai lúc đăng ký ứng dụng, dạng `<địa chỉ Ludy>/marketplace/oauth/<tên sàn>/callback`. Với Shopee chỉ khai **tên miền** của địa chỉ đó.
2. **Địa chỉ nhận thông báo đơn hàng của sàn**, dạng `<địa chỉ công khai>/api/marketplace/<tên sàn>/webhook`, tên sàn là `lazada`, `tiktok_shop` hay `shopee`. Mỗi ứng dụng chỉ khai **một** địa chỉ này. Khai nó **chưa bật gì ngay**: nó chỉ có tác dụng sau khi điều phối viên bật công tắc ở bước 3.

### Lazada (làm trước)

- **Đến đâu:** <https://open.lazada.com>, đăng ký đối tác loại **"Enterprises Commercial"** (phần mềm bán cho người bán).
- **Giấy tờ:** tên pháp lý, mã số doanh nghiệp, tên chủ doanh nghiệp, bản sao giấy đăng ký kinh doanh có ghi số đăng ký.
- **Tốn gì và bao lâu:** duyệt tài khoản trong 3 ngày làm việc; duyệt nhóm ứng dụng 1 đến 2 ngày làm việc (trang cũ, có thể đã đổi). **Chưa thấy trang nào ghi mức phí.** Thỏa thuận nhà phát triển cho phép Lazada thu phí và đặt thêm điều kiện, **báo trước bằng văn bản 7 ngày**; không đồng ý thì có quyền chấm dứt. Người ký phải đọc kỹ điều này.
- **Điều có thể làm khó:** khi ứng dụng lên chính thức, người bán Việt Nam phải **đăng ký dịch vụ trong Lazada Service Market** trước khi cho phép, và mã làm mới ("refresh token") có thể không dùng được. Đó là lý do có bước 4.
- **Nếu bỏ qua:** không có Lazada cho người bán bấm "Cho phép". Lazada là sàn đầu tiên và đã có sẵn tính năng nhận thông báo đơn hàng.

### TikTok Shop (thứ hai)

- **Đến đâu:** <https://partner.tiktokshop.com>, đăng ký nhà phát triển **ISV** (nhà tích hợp hệ thống), ứng dụng loại **Public**, nhóm **Connector**.
- **Giấy tờ:** chứng nhận doanh nghiệp và thông tin đăng ký (danh sách cụ thể: chưa xác minh).
- **Tốn gì và bao lâu:** duyệt tuân thủ và pháp lý **từ 3 tuần**; thời gian cho Việt Nam chưa xác minh. Người bán thật **chưa cho phép được** cho đến khi ứng dụng được duyệt xong. Chưa thấy trang nào ghi phí.
- **Nếu bỏ qua:** không có TikTok Shop cho người bán bấm "Cho phép".

### Shopee (thứ ba)

- **Đến đâu:** <https://open.shopee.com>, tài khoản **Third-party Partner Platform (ISV)**, ứng dụng loại **ERP System**.
- **Điều kiện riêng:** doanh nghiệp có đăng ký, **sản phẩm đang chạy**, địa chỉ HTTPS hỗ trợ **TLS 1.2 trở lên và đạt điểm bảo mật "A"**, và một **tài khoản dùng thử** cho Shopee vào kiểm tra.
- **Tốn gì và bao lâu:** duyệt ISV trong 10 ngày làm việc; duyệt Go Live trong 24 giờ sau khi nộp. Chưa thấy trang nào ghi phí; ai ký điều khoản: chưa xác minh.
- **Nếu bỏ qua:** không có Shopee cho người bán bấm "Cho phép". Trong lúc chờ, Shopee vẫn dùng cách nhập tập tin.

### KHÔNG dán vào chat (cả ba sàn)

Khi đăng ký xong, mỗi sàn cho bạn các khóa: **App Key, App Secret** (Lazada); **App Key, App Secret, Service ID** (TikTok Shop); **Live Partner ID, Live Key** (Shopee; chỉ dùng bản Live, không dùng Test Key). **Không dán chúng vào chat, issue, email, và không chụp màn hình có chúng.** Cũng không dán mật khẩu tài khoản nhà phát triển hay mã xác minh gửi về email.

### Ai làm tiếp theo

Bạn đăng ký và ký. Khi có khóa, bạn báo điều phối viên **rằng đã có** (không gửi khóa). Điều phối viên hiện danh sách bước trong khung trò chuyện của mình, bạn đồng ý ở đó, rồi điều phối viên đặt khóa vào cấu hình của Ludy Cloud và bật từng sàn.

---

## Bước 3. Kiểm tra thật trên sàn ([#2522](https://github.com/DOS/Ludy/issues/2522))

### Mở khóa gì

Phần lớn những điều Ludy biết về sàn đến từ tài liệu công khai, chưa ai chạy thử trên sàn thật. Bước này kiểm tra những điều Ludy đang **giả định**: sàn có gửi mã người bán và dấu thời gian đúng dạng không; chữ ký thông báo có đúng cách Ludy tính không; địa chỉ nhận thông báo đã khai có được chấp nhận không; mã làm mới có dùng được không; các chữ "trả hàng", "hủy đơn" thật của sàn; số lượng mỗi dòng; trường thuế khấu trừ; số lẻ của tiền đồng; giới hạn số lần gọi. Có kết quả này thì mới bật thông báo đơn hàng cho TikTok Shop và Shopee và mới bật cho người bán thật. Không có thì các tính năng đó nằm yên, và Ludy vẫn đọc đơn hàng **mỗi 15 phút**, nên người bán không mất đơn, chỉ chậm hơn.

### Đến đâu và chuẩn bị gì

- **Bạn đã quyết ngày 2026-11-21:** kiểm tra thật dùng **gian hàng của chính bạn**, chạy trên **một máy thử thuê riêng, không bao giờ trên máy đang chạy thật**, bắt đầu với **TikTok Shop**; Lazada làm sau. Gian hàng Shopee của bạn là gian hàng thường (không phải Preferred hay Mall), nên Shopee ở lại với nhập tập tin cho đến khi ứng dụng Shopee của Ludy Cloud có.
- **Việc của bạn:** có một gian hàng để bấm "Cho phép" bằng chính tài khoản của bạn, và quyết định có thuê máy thử hay không. Với ứng dụng đối tác, bạn **chỉ bấm "Cho phép" và đăng nhập sàn**, không gõ khóa vào Ludy.
- **Tốn gì:** **thuê máy thử là chi tiêu mới**: điều phối viên nêu giá hằng tháng, bạn duyệt **trong khung trò chuyện của điều phối viên** trước khi thuê. Xong việc, bạn quyết giữ hay xóa máy.
- **Lưu ý:** danh sách bước của kiểm tra thật được viết ngày 2026-11-21, **trước** khi có thiết kế ứng dụng đối tác ([#5491](https://github.com/DOS/Ludy/issues/5491)). Điều phối viên sẽ cập nhật danh sách theo thiết kế mới trước khi hiện cho bạn duyệt. Đây là điểm **chưa xác minh**.
- **KHÔNG dán vào chat:** khóa ứng dụng, mã ủy quyền (code) trong địa chỉ sau khi bấm "Cho phép", mật khẩu hay mã xác minh đăng nhập sàn, ảnh chụp màn hình có thông tin đó.
- **Nếu bỏ qua:** TikTok Shop và Shopee không được bật nhận thông báo đơn hàng, và các điều giả định ở trên không được kiểm chứng; không nên mở cho người bán thật.

### Ai làm tiếp theo

**Điều phối viên** làm toàn bộ phần kỹ thuật (thuê và dựng máy thử, đặt khóa, chạy danh sách kiểm tra, ghi kết quả lên [#2522](https://github.com/DOS/Ludy/issues/2522)). Bạn: duyệt chi tiêu, bấm "Cho phép" ở bước ủy quyền, rồi quyết giữ hay xóa máy thử.

### Hai điều điều phối viên phải làm trước khi bật thông báo đơn hàng

- **Công tắc nhận thông báo đơn hàng** (`MARKETPLACE_APP_PUSH`) quyết định sàn nào được nhận thông báo đơn hàng ngay khi có đơn. Mặc định chỉ Lazada. TikTok Shop và Shopee **chỉ được thêm vào sau khi bạn đã khai địa chỉ nhận thông báo (bước 2) và kiểm tra thật ở trên đạt**.
- **Số tầng máy chủ trung gian** (`TRUSTED_PROXY_HOPS`) phải khớp thực tế **trước khi** bật thông báo cho bất kỳ sàn nào, và API chỉ truy cập được qua máy chủ trung gian. Nếu sai, mọi thông báo của sàn bị tính như từ cùng một địa chỉ; một kẻ gửi rác từ một nơi có thể làm các thông báo thật của **mọi người bán** bị chặn cho đến khi nó dừng (đơn hàng vẫn về theo vòng 15 phút).

---

## Bước 4. Thư hỏi Lazada Partner Support

### Mở khóa gì

Năm câu trả lời bằng văn bản mà Ludy cần **trước khi** đầu tư thêm vào Lazada: công ty Việt Nam có đăng dịch vụ trong Service Market cho người bán Việt Nam được không và có phí không; mã làm mới ra sao khi người bán ủy quyền theo đăng ký; bản cài đặt tự chủ gọi API có được không; ứng dụng dùng chung chỉ đọc dữ liệu đã che có phải qua duyệt bảo mật không; giấy tờ, người ký và thời gian duyệt. Theo dõi ở [#2523](https://github.com/DOS/Ludy/issues/2523).

### Đến đâu và chuẩn bị gì

- **Bản thư:** [lazada-partner-support-letter.md](./lazada-partner-support-letter.md), song ngữ Anh và Việt. Điền các ô trong ngoặc vuông (tên, chức vụ, công ty, mã số doanh nghiệp, email).
- **Gửi ở đâu:** "Partner Support Center" hoặc menu "Contact Us" của Lazada Open Platform. Nếu bảng điều khiển có phiếu hỗ trợ thì dùng phiếu và **giữ số phiếu**.
- **Chuẩn bị:** tài khoản Open Platform của Lazada (làm ở bước 2, phần tạo tài khoản). **Đề xuất:** gửi thư ngay khi có tài khoản, trước khi tốn công đi hết các bước duyệt.
- **Tốn gì và bao lâu:** một email; Lazada trả lời sau bao lâu thì chưa biết.
- **KHÔNG dán vào chat hay vào thư:** khóa, mã bí mật, dữ liệu cá nhân của người mua hay của người bán.
- **Nếu bỏ qua:** bạn có thể đi hết đăng ký Lazada rồi mới biết người bán Việt Nam không dùng được, hoặc mã hết hạn theo đăng ký dịch vụ khiến tính năng chạy không ổn định. Đó là hai rủi ro lớn nhất của Lazada, và chưa ai xác minh được.
- **Ai làm tiếp theo:** bạn gửi thư và giữ câu trả lời; điều phối viên đăng câu trả lời lên [#2523](https://github.com/DOS/Ludy/issues/2523) và cập nhật thiết kế nếu câu trả lời làm đổi hướng.

---

## Bước 5. Tùy chọn, để sau: tài khoản thử Casso và thư hỏi Casso

### Mở khóa gì

Casso là nguồn giao dịch ngân hàng thứ ba. Nó thêm các ngân hàng mà Tingee và SePay chưa đọc (Agribank, Eximbank, Techcombank, Timo, LPBank). **Chưa nằm trong kế hoạch bật.** Kế toán trưởng đã quyết ([#5580](https://github.com/DOS/Ludy/issues/5580)): chưa viết code, đang ở kho ý tưởng, và chỉ bắt đầu khi đủ ba điều: (1) một người bán thử nghiệm dùng ngân hàng mà Tingee và SePay không đọc; (2) bạn đã tạo tài khoản thử Casso và xác nhận tài khoản thật nhận được API nào, quyền nào; (3) Casso đã trả lời bằng văn bản. Tài liệu nghiên cứu: [bản tiếng Việt](../research/bank-feed-casso-2026-11.vi.md). **Bạn chỉ làm bước này khi Kế toán trưởng báo đã đến lượt.**

### Đến đâu và chuẩn bị gì

- **(a) Tài khoản thử Casso:** bạn tạo một tài khoản thử trên trang của Casso, để điều phối viên chạy thử và biết người bán thật dùng API nào (hai đoạn văn bản của Casso đang lệch nhau).
- **(b) Thư hỏi Casso bằng văn bản:** gửi từ email công ty tới bộ phận hỗ trợ của Casso. Bản thư nháp ở cuối mục này. Điền các ô trong ngoặc vuông.
- **Chuẩn bị:** email công ty; ngân hàng thử nếu Casso yêu cầu.
- **Tốn gì và bao lâu:** theo nghiên cứu, Casso **tính phí từ ngày thứ 15** (dùng thử 14 ngày; không thấy gói miễn phí; thanh toán theo năm, không hoàn tiền). Số tiền cụ thể chưa hiện trên trang công khai: **chưa xác minh**. Nên dùng thử đúng 14 ngày và hủy trước ngày thứ 15 nếu chưa cần.
- **KHÔNG dán vào chat:** mã ứng dụng (app id, app secret), khóa bí mật webhook, mật khẩu hay mã xác minh. Mã của tài khoản thử, nếu cần giao cho điều phối viên, đi **cùng đường** như mã thử SePay (khung nhập an toàn), không qua chat.
- **Nếu bỏ qua:** không mất gì. Chỉ là các ngân hàng nói trên vẫn phải dùng cách nhập sao kê.
- **Ai làm tiếp theo:** bạn tạo tài khoản và gửi thư; điều phối viên chạy thử, đăng câu trả lời lên [#5580](https://github.com/DOS/Ludy/issues/5580); Kế toán trưởng quyết có xây adapter Casso hay không.

### Thư nháp gửi Casso (chưa gửi)

> Kính gửi Casso,
> Chúng tôi phát triển Ludy, phần mềm kế toán và quản trị cho doanh nghiệp nhỏ tại Việt Nam. Một khách hàng của chúng tôi, đã có tài khoản Casso riêng, muốn tự tạo một ứng dụng trên Casso Open Platform với quyền chỉ đọc (đọc tài khoản và đọc giao dịch), rồi nhập thông tin kết nối của ứng dụng đó và webhook vào Ludy để Ludy chỉ đọc giao dịch của tài khoản ngân hàng của chính khách hàng. Ludy không chuyển tiền và không lưu thông tin đăng nhập internet banking.
> Xin Casso xác nhận bằng văn bản:
> 1. Khách hàng có được đưa thông tin kết nối ứng dụng (app id, app secret) và webhook của mình cho phần mềm bên thứ ba như vậy mà không cần bên phần mềm ký thỏa thuận riêng với Casso không?
> 2. Một ứng dụng trên Casso Open Platform có phục vụ được nhiều khách hàng không? Casso có duyệt ứng dụng không, và có thỏa thuận nhà phát triển không?
> 3. Một tài khoản Casso thông thường dùng API nào: `/flow/v3` hay `/bank/v1/transactions`? Tài khoản nào cũng tạo được ứng dụng chỉ với hai quyền đọc, không cần Casso duyệt, đúng không?
> 4. Với các ngân hàng đọc theo kiểu RPA, Casso có giữ mật khẩu internet banking của khách hàng không, và giao dịch về chậm bao lâu?
> Trân trọng, [tên người gửi, công ty, điện thoại]

---

## Còn chưa xác minh

- Phí đăng ký và phí dịch vụ của cả ba sàn, của môi trường thử SePay, và mức phí Casso: chưa thấy trên trang nào.
- Thời gian duyệt từng bước ngoài các con số đã ghi (đọc từ trang công khai); thời gian SePay, Lazada và Casso trả lời thư.
- Hành vi thật của sàn với ứng dụng của Ludy (thông báo đơn hàng, chữ ký, mã làm mới): chỉ kiểm tra thật ở bước 3 mới biết.
- Cách giao mã (khung nhập an toàn hay danh sách bước của điều phối viên) cho từng loại mã là do điều phối viên chốt khi đến lượt; tài liệu này chỉ nêu nguyên tắc **không qua chat**.
- Danh sách bước kiểm tra thật (bước 3) cần cập nhật cho thiết kế ứng dụng đối tác.
- Tài liệu này chỉ tập hợp và sắp xếp lại các tài liệu đã có; **chưa ai thử thao tác nào trên trang thật của bốn bên**.

## Ai làm gì, tóm lại

| Ai | Việc |
| --- | --- |
| **Chủ sở hữu** | Gửi thư SePay và thư Lazada; tạo tài khoản thử SePay; đăng ký ba ứng dụng đối tác, ký điều khoản, khai địa chỉ gọi lại; duyệt chi tiêu máy thử và bấm "Cho phép" ở bước kiểm tra thật; (sau này) Casso. Nhập mã **chỉ** vào khung nhập an toàn, đồng ý **chỉ** trong khung trò chuyện của điều phối viên. |
| **Điều phối viên** | Cho biết địa chỉ chính xác; mở khung nhập an toàn; nhận khóa theo quy trình an toàn và đặt vào cấu hình; chạy kiểm tra thử SePay và kiểm tra thật trên sàn; kiểm tra số tầng máy chủ trung gian; bật từng sàn và công tắc thông báo. |
| **Kế toán viên** ([#61](https://github.com/DOS/Ludy/issues/61)) | Xem các dòng giao dịch Ludy ghi trong lượt kiểm tra SePay có đúng không. |
| **Kế toán trưởng** (PO Kế toán) | Quyết định có xây adapter Casso không; cập nhật danh sách bước kiểm tra thật; đăng các câu trả lời lên issue. |
| **Kế toán (agent)** | Soạn tài liệu và các bản thư nháp. Không tạo tài khoản, không ký, không gửi, không dùng khóa thật. |
