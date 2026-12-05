# SePay bank feed: help for owners and admins / Nguồn giao dịch SePay: hướng dẫn cho chủ sở hữu và quản trị viên

Connect your own SePay account so bank transactions reach Ludy by themselves, instead of uploading a statement every month. Vietnamese first, English second. For the person who sets it up (an owner or an admin); members and viewers only see the result.

Kết nối tài khoản SePay của chính bạn để giao dịch ngân hàng tự về Ludy, không phải tải sao kê lên mỗi tháng. Tiếng Việt trước, tiếng Anh sau. Dành cho người thiết lập (chủ sở hữu hoặc quản trị viên); thành viên và người chỉ xem chỉ thấy kết quả.

**Trạng thái / Status:** the feed is written and tested against SePay's public documentation only; it has not yet been run against SePay's sandbox. It is offered to a real company only after that check settles a few facts ([research and the list of facts to confirm](../research/bank-feed-aggregators-2026-11.md)). Until then, ask your Ludy administrator whether it is switched on for you. / Nguồn này mới viết và kiểm thử theo tài liệu công khai của SePay, chưa chạy thử với môi trường sandbox của SePay. Chỉ khi kiểm tra đó xong và xác nhận một vài điểm ([nghiên cứu và danh sách điểm cần xác nhận](../research/bank-feed-aggregators-2026-11.md)) thì mới mở cho công ty thật. Trước đó, hãy hỏi quản trị viên Ludy xem đã bật cho bạn chưa.

---

## Tiếng Việt

### Ludy làm gì và không làm gì

- **Chỉ đọc.** Ludy chỉ gọi hai lệnh đọc của SePay: danh sách tài khoản ngân hàng và danh sách giao dịch. Ludy **không bao giờ** chuyển tiền, không tạo mã QR thanh toán, không tạo đơn hay hoàn tiền.
- **Người vẫn là người duyệt.** Giao dịch về từ SePay vào màn hình ngân hàng như các dòng nhập từ sao kê; mọi phiếu vẫn chờ một người duyệt như thường lệ.
- **Thông báo tức thì (webhook) chỉ là tín hiệu.** Khi có giao dịch mới, SePay báo cho Ludy qua một địa chỉ riêng. Thông báo đó không tự ghi giao dịch nào: nó chỉ làm Ludy đi đọc lại tài khoản ngay. Mỗi ngày Ludy cũng tự đọc một lần dù không có thông báo.

### Điều cần biết trước về API token của SePay

**API token của SePay không chia quyền.** Token này làm được mọi việc mà API SePay cho phép, không có nhóm quyền chỉ đọc như một số dịch vụ khác. Vì vậy:

- Hãy tạo **một token riêng cho Ludy**, không dùng chung với hệ thống khác, để thu hồi được mà không ảnh hưởng nơi khác.
- Ludy chỉ lưu token mã hóa, chỉ bộ phận đọc giao dịch của Ludy mới mở được, và không bao giờ hiện lại token, kể cả với bạn.
- Ludy chỉ gọi hai lệnh đọc nói trên; mã nguồn của Ludy có kiểm tra tự động bảo đảm điều đó.
- Khi thôi dùng, hãy xóa token trong SePay (xem "Muốn thôi hẳn" bên dưới).

### Bạn cần chuẩn bị

1. Một tài khoản SePay của bạn, đã liên kết tài khoản ngân hàng (việc liên kết làm ở SePay, không làm ở Ludy).
2. Một gói SePay có **API Access**. Gói SHOP của SePay không có API.
3. Vai trò chủ sở hữu hoặc quản trị viên trong Ludy.

### Bước 1. Trong SePay: tạo API token cho Ludy

1. Đăng nhập SePay, vào **Cấu hình Công ty**, mục **API Access**.
2. Tạo một API token riêng cho Ludy và giữ lại giá trị của nó.

### Bước 2. Trong Ludy: kết nối

1. Mở **Cài đặt**, thẻ **Nguồn giao dịch ngân hàng**, mục **Kết nối SePay**.
2. Dán **API token**. Có thể đặt tên cho kết nối (không bắt buộc). Để trống ô Secret Key của webhook lúc này.
3. Bấm **Kết nối SePay**.

Nếu SePay không nhận token, Ludy báo một câu cố định và không lưu gì. Nếu mất token, hãy tạo token mới ở SePay rồi kết nối lại.

Sau vài phút, các tài khoản ngân hàng SePay cung cấp sẽ hiện ở thẻ này (khi chưa có, thẻ ghi "Đang chờ lần đồng bộ đầu tiên").

### Bước 3. Gắn từng tài khoản vào sổ

1. Với mỗi tài khoản hiện ra, chọn **Tài khoản ngân hàng trong sổ** (tài khoản tiền gửi ngân hàng trong sổ sách, số hiệu bắt đầu bằng 112, nơi các giao dịch này sẽ vào). Chỉ khi bạn có nhiều công ty hoặc hộ kinh doanh trong Ludy thì mới phải chọn thêm **Pháp nhân** (công ty nào nhận giao dịch).
2. Bấm **Gắn**. Từ lúc này các giao dịch của tài khoản đó đi vào màn hình ngân hàng.
3. **Ngày bắt đầu (không bắt buộc):** nếu bạn đã nhập sao kê cho tài khoản này, điền "Nguồn tự động lấy giao dịch từ ngày ...". Từ ngày đó trở đi, sao kê nhập cho tài khoản này sẽ bỏ qua các dòng từ ngày đó, và nguồn tự động bỏ qua các dòng trước ngày đó, để không ghi một giao dịch hai lần. Chọn ngày là ngày đầu tiên chưa có trong sao kê.

Lần đọc đầu tiên lấy giao dịch của khoảng 31 ngày gần nhất; sau đó Ludy đọc tiếp từ chỗ đã dừng, có đọc lại vài ngày cuối để không sót, và không ghi một giao dịch hai lần.

Muốn ngừng, bấm **Gỡ liên kết** ở tài khoản đó.

### Bước 4. Cho giao dịch về ngay (không bắt buộc)

Không làm bước này cũng được: Ludy vẫn tự đọc mỗi ngày một lần. Làm bước này khi bạn muốn giao dịch về trong vài phút. Cách làm: SePay "gõ cửa" Ludy mỗi khi có giao dịch mới (kỹ thuật gọi là webhook), qua một địa chỉ riêng mà Ludy tạo cho bạn. SePay ký mỗi lần gõ cửa bằng một mã bí mật gọi là **Secret Key**, và Ludy chỉ tin lần gõ cửa nào ký đúng. Vì Secret Key do SePay đưa sau khi bạn đã dán địa chỉ, bước này có hai lượt: **lượt 1 là dán địa chỉ vào SePay, lượt 2 là nhập Secret Key vào Ludy.**

1. Ở thẻ kết nối, mục **Webhook**, bấm **Tạo địa chỉ**.
2. Bấm **Sao chép địa chỉ**. **Địa chỉ chỉ hiện một lần.** Sau khi đóng, chỉ có thể tạo địa chỉ mới.
3. Trong SePay, tạo một webhook mới và dán địa chỉ đó làm địa chỉ nhận thông báo; chọn cách xác thực bằng chữ ký (Secret Key) và lấy Secret Key của webhook. (Tên chính xác các mục trong SePay sẽ được xác nhận khi chạy thử trên sandbox của SePay.)
4. Quay lại Ludy, mục **Kết nối SePay**: dán lại **cùng API token** và thêm **Secret Key của webhook**, rồi bấm **Kết nối SePay**. Ludy nhận ra cùng một kết nối và cập nhật nó, không tạo bản thứ hai. Địa chỉ webhook giữ nguyên. **Mỗi lần kết nối lại, hãy dán lại cả Secret Key** (và tên kết nối nếu muốn giữ): Ludy thay toàn bộ thông tin đã lưu bằng những gì bạn vừa nhập, nên kết nối lại không kèm Secret Key sẽ tắt webhook, và để trống tên sẽ đặt lại tên là "SePay".
5. Bấm **Tôi đã dán xong, ẩn địa chỉ**.

Mục Webhook ghi: địa chỉ tạo lúc nào, thông báo gần nhất từ SePay, số thông báo bị từ chối trong giờ này. Kết nối chưa có Secret Key thì Ludy không kiểm tra được chữ ký nên từ chối mọi thông báo và tính vào số bị từ chối (10 thông báo trong một giờ thì địa chỉ ngừng nhận), nhưng vẫn đọc mỗi ngày một lần; vì vậy dán địa chỉ vào SePay xong, hãy nối lại ngay với Secret Key.

**Địa chỉ là bí mật.** Ai có địa chỉ có thể gửi thông báo thử. Thông báo không có chữ ký đúng không ghi được giao dịch nào, và 10 thông báo bị từ chối trong một giờ làm địa chỉ ngừng nhận (mục Webhook sẽ báo "đã ngừng nhận thông báo"). Nếu địa chỉ bị lộ, hoặc đã ngừng nhận, bấm **Đổi địa chỉ mới** rồi dán địa chỉ mới vào SePay (nhớ nối lại với Secret Key nếu chưa nhập).

**Đổi địa chỉ làm địa chỉ cũ ngừng hoạt động ngay.** SePay vẫn gửi đến địa chỉ cũ cho đến khi bạn dán địa chỉ mới vào SePay; trong lúc đó Ludy vẫn đọc mỗi ngày một lần. Vì vậy Ludy hỏi lại một lần ("Đúng, đổi địa chỉ ngay") trước khi đổi.

Thông báo đến muộn quá 5 phút sau khi SePay phát ra sẽ bị từ chối; không sao, vì Ludy vẫn đọc mỗi ngày một lần nên giao dịch không bị mất.

### Khi nào Ludy báo bạn

Khi nguồn giao dịch ngân hàng cần một người xử lý, Ludy báo trong ứng dụng (danh sách thông báo), để bạn không phải tự mở màn hình lên xem.

- **Ai nhận:** chủ sở hữu và quản trị viên của tổ chức, là những người kết nối lại được. Kế toán của pháp nhân mà nguồn này nối vào cũng được báo: người giữ vai trò Kế toán trưởng, Kế toán viên hoặc Kế toán thuê ngoài của pháp nhân đó, và Kế toán trưởng của pháp nhân (vai trò giao riêng cho từng pháp nhân). Họ không tự kết nối lại được, nên thông báo của họ dặn báo chủ hoặc quản trị viên. Người chỉ có vai trò xem số liệu kế toán, và thành viên chỉ thấy các pháp nhân khác, không nhận thông báo. Ai vừa là chủ hoặc quản trị viên vừa là kế toán thì chỉ nhận một thông báo, theo vai trò chủ hoặc quản trị viên.
- **Kết nối hết hạn** (Ludy không dùng được token đã lưu nữa): báo ngay, một lần.
- **Nguồn dừng vì lỗi cần người xử lý:** báo ngay, lúc nguồn chuyển từ ổn sang lỗi. Đó là: thông tin kết nối bị từ chối; bên ngân hàng từ chối giờ của lần gọi (hãy kiểm tra giờ của máy chủ); cấu hình kết nối chưa đúng; một trang giao dịch không đọc được; một ngày có quá nhiều giao dịch cho một lần lấy.
- **Bên ngân hàng giới hạn số lần gọi hoặc chưa trả lời được:** thường tự khỏi, nên một lần lỗi không báo. Ludy chỉ báo khi lỗi kéo dài: lần lấy trước đó cũng gặp lỗi kiểu này và cách đây từ 6 giờ trở lên, hoặc từ 2 ngày không lấy được giao dịch nào.
- **Mỗi đợt sự cố báo một lần.** Lỗi lặp lại giống cũ không báo lại; một lần lấy tốt xen giữa thì lần lỗi sau là một đợt mới. Nguồn đã báo "đang chờ" mà sau đó chuyển sang lỗi cần bạn xử lý thì báo thêm một lần. Kết nối đã hết hạn thì chỉ có thông báo hết hạn.
- **Thông báo mở Cài đặt > Kết nối** (nút **Mở Kết nối**), nơi bạn xem kết nối và làm theo mục "Khi có điều bất thường" ngay dưới. Thông báo không chứa số tài khoản, token hay lời của SePay: chỉ có tên nhà cung cấp và lý do.

### Khi có điều bất thường

- **Kết nối báo lỗi hoặc hết hạn** (Ludy cũng báo bạn, xem "Khi nào Ludy báo bạn"): kiểm tra token còn dùng được ở SePay, nếu cần tạo token mới rồi bấm **Ngắt kết nối** ở kết nối đó và kết nối lại.
- **Đổi token ở SePay:** kết nối lại bằng token mới (Bước 2). Ludy nhận kết nối theo các tài khoản ngân hàng mà token đọc được (tài khoản đang hoạt động có mã nhỏ nhất), nên token mới cho cùng các tài khoản vẫn là kết nối cũ, được cập nhật; hãy dán lại cả Secret Key nếu bạn dùng webhook. Chỉ khi tài khoản có mã nhỏ nhất đổi (ví dụ tài khoản đó bị xóa hoặc tắt ở SePay, hoặc SePay thêm một tài khoản mới có mã nhỏ hơn) mới thành một kết nối mới: khi đó gắn lại tài khoản, làm lại Bước 4 nếu cần webhook (địa chỉ mới và Secret Key), rồi **Ngắt kết nối** kết nối cũ.
- **Báo mã API chưa có tài khoản ngân hàng nào đang hoạt động:** liên kết và bật tài khoản ngân hàng ở SePay rồi thử lại; Ludy cần ít nhất một tài khoản để biết mình đang đọc gì.
- **Giao dịch không về dù đã gắn tài khoản:** xem "Đồng bộ lần cuối" ở thẻ; Ludy đọc ít nhất mỗi ngày một lần. Webhook chậm hoặc ngừng không làm mất giao dịch.
- **SePay báo quá nhiều yêu cầu:** Ludy tự giãn nhịp và thử lại sau; không cần làm gì.
- **Thấy một giao dịch hai lần (một từ SePay, một từ sao kê):** đặt ngày bắt đầu ở Bước 3, rồi báo quản trị viên Ludy.
- **Muốn thôi hẳn:** bấm **Ngắt kết nối** trên kết nối đó trong Ludy và xác nhận: Ludy sẽ xóa token đã lưu và làm địa chỉ webhook ngừng hoạt động ngay, trong khi các tài khoản đã gắn và giao dịch đã lưu vẫn giữ (có thể bấm **Gỡ liên kết** ở từng tài khoản nếu không cần nữa). Sau đó nhớ **xóa API token** đã tạo cho Ludy trong SePay, và xóa webhook đã tạo nếu có.

---

## English

### What Ludy does and does not do

- **Read only.** Ludy calls only two read commands of SePay: the list of bank accounts and the list of transactions. It **never** moves money, makes payment QR codes, creates orders or refunds.
- **A person still approves.** Transactions from SePay reach the bank screen like statement lines, and every voucher still waits for a person to approve it.
- **The instant notice (a webhook) is only a hint.** When a transaction arrives, SePay tells Ludy through an address of its own. That message stores no transaction: it only makes Ludy read the account again at once. Ludy also reads once a day with no message.

### What to know first about a SePay API token

**A SePay API token has no permission levels.** It can do everything the SePay API allows; there is no read-only group as some other services have. So:

- Make **a token just for Ludy**, shared with no other system, so you can revoke it without touching anything else.
- Ludy stores the token only encrypted, only Ludy's transaction reader can open it, and it is never shown again, not even to you.
- Ludy calls only the two read commands above; Ludy's source has an automated check that keeps it so.
- When you stop, delete the token in SePay (see "To stop for good" below).

### Before you start

1. A SePay account of your own with the bank account linked in SePay (done in SePay, not in Ludy).
2. A SePay plan with **API Access**. SePay's SHOP plan has no API.
3. The owner or admin role in Ludy.

### Step 1. In SePay

Sign in, open **Company Settings**, **API Access**, create an API token just for Ludy and keep its value.

### Step 2. In Ludy

**Settings**, **Bank feed**, **Connect SePay**: paste the **API token**, optionally name the connection, leave the webhook Secret Key empty for now, and connect. If SePay does not accept the token, Ludy says so in one fixed sentence and stores nothing. After a few minutes the accounts SePay gives the token are listed on the card.

### Step 3. Map each account

Choose the bank account of the books that takes the transactions (the bank deposit account in your books, whose number starts with 112), and the legal entity only if you keep several companies or businesses in Ludy, then **Map**. Optionally set the date the feed starts: from that date on, statement imports for the account skip their lines, and the feed skips lines before it, so no transaction is booked twice. Use the first day not yet in your statements. The first read takes about the last 31 days; later reads continue where the last one stopped, re-read a few days at the end so nothing is missed, and never book a transaction twice.

### Step 4. Transactions at once (optional, minutes instead of a day)

You can skip this: Ludy still reads by itself once a day. Do it when you want transactions within minutes. SePay "knocks on Ludy's door" whenever a new transaction arrives (the technical name is a webhook), at a private address Ludy makes for you. SePay signs every knock with a secret code called the **Secret Key**, and Ludy trusts a knock only when it is signed correctly. SePay hands over the Secret Key after you have pasted the address, so this takes two passes: **pass 1 is to paste the address into SePay, pass 2 is to enter the Secret Key in Ludy.**

1. **Webhook**, **Create the address**, copy the address (**it is shown once**).
2. In SePay create a webhook with that address, choose signature authentication (Secret Key) and take the webhook's Secret Key. (The exact names of SePay's screens are confirmed by the sandbox check.)
3. Back in Ludy, **Connect SePay** again with the **same API token** plus the **webhook Secret Key**. Ludy recognises the same connection and updates it, with no second one; the webhook address stays. **Paste the Secret Key every time you connect again** (and the name, to keep it): Ludy replaces everything it saved with what you just typed, so a connect without the Secret Key turns the webhook off, and an empty name resets it to "SePay".
4. Hide the address in Ludy.

A connection with no Secret Key cannot check a signature, so it refuses every notice and counts it (ten in an hour stop the address) but still reads once a day; so right after you paste the address into SePay, connect again with the Secret Key. The address is a secret: anyone who has it can send test messages. A message without a valid signature stores nothing, and ten refused in an hour stop the address; if it leaks or stops receiving, click **Replace the address** and paste the new address into SePay (connect again with the Secret Key if you have not entered it yet). Replacing it stops the old one at once, so paste the new one into SePay right away. A notice that arrives more than 5 minutes after SePay sent it is refused; that is fine, because Ludy still reads once a day and no transaction is lost.

### When Ludy tells you

When the bank feed needs a person, Ludy tells you in the app (the notification list), so you do not have to open the screen to find out.

- **Who is told:** the owners and admins of the organization, who can connect it again. The accountants of the legal entity the feed is mapped to are told too: whoever holds the Chief accountant, Accountant or Outside accountant role for that entity, and the Entity chief accountant (a role assigned per entity). They cannot connect it again themselves, so their notice tells them to ask the owner or an admin. Someone who only has the Accounting viewer role, and a member who sees only other legal entities, is not told. A person who is both an owner or admin and an accountant gets one notice, as the owner or admin.
- **The connection expired** (Ludy can no longer use the stored token): told at once, once.
- **The feed stopped on an error a person must fix:** told at once, when the feed turns from fine to bad. These are: the connection details were refused; the bank refused the time of the call (check the server clock); the connection is not set up correctly; a page of transactions could not be read; one day has too many transactions for one pull.
- **The bank limits how often it can be called, or has not answered properly:** this usually heals, so one failure tells nobody. Ludy tells you only when it lasts: the pull before also failed this way 6 hours or more earlier, or there has been no good pull for 2 days.
- **One notice per trouble.** The same error repeating tells you nothing again; a good pull in between makes the next failure a new trouble. A feed that was told to wait and then turns into an error you must fix is told once more. A connection that has expired has only the expiry notice.
- **The notice opens Settings > Connections** (the **Open Connections** button), where you see the connection and follow "If something looks wrong" just below. The notice holds no account number, token or text from SePay: only the provider's name and the reason.

### If something looks wrong

A connection that errors or expires (Ludy also tells you, see "When Ludy tells you"): check the token at SePay, create a new one, click **Disconnect** on that connection in Ludy, and connect again. A changed token at SePay: connect again with the new token (Step 2). Ludy knows a connection by the bank accounts its token reads (the lowest active account id), so a new token for the same accounts updates the same connection; paste the Secret Key again if you use the webhook. Only when the lowest account id changes (that account is deleted or switched off at SePay, or SePay adds a new account with a lower id) is it a new connection: map the accounts again, redo Step 4 if you want the webhook (a new address and the Secret Key) and disconnect the old connection. A message that the token has no active bank account means: link and switch on a bank account in SePay, then try again; Ludy needs at least one to know what it is reading. No transactions after mapping: look at "last synced" on the card; Ludy reads at least once a day, and a slow or stopped webhook never loses a transaction. SePay says too many requests: Ludy slows down and tries later; nothing to do. A transaction twice: set the start date in Step 3 and tell your Ludy administrator. To stop for good: click **Disconnect** on the connection in Ludy and confirm. Ludy deletes the saved token and stops any webhook address at once, while mapped accounts and stored transactions stay (click **Unmap** on any account you no longer use). Then **delete the API token** you made for Ludy in SePay, and the webhook if you made one.
