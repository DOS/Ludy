# Lazada Partner Support letter (draft) / Thư hỏi Lazada Partner Support (bản nháp)

**Status / Trạng thái:** a draft for the owner to read, edit and send from the owner's own account. Nothing has been sent. Fill the square brackets before sending. Do not put keys, secrets or personal data in the letter. / Bản nháp để chủ sở hữu đọc, sửa và tự gửi từ tài khoản của mình. Chưa gửi gì. Điền các ô trong ngoặc vuông trước khi gửi. Không đưa khóa, mã bí mật hay dữ liệu cá nhân vào thư.

**Drafted / Ngày soạn:** 2026-11-29. **Where it comes from / Nguồn gốc:** the open questions of [docs/plan/stock-and-marketplaces.md](../plan/stock-and-marketplaces.md) section 10 and the findings of the guide [marketplace-partner-registration.vi.md](./marketplace-partner-registration.vi.md). **Issue / Việc:** [#2523](https://github.com/DOS/Ludy/issues/2523).

**Where to send it / Gửi ở đâu:** the Lazada Open Platform "Partner Support Center", or the "Contact Us" menu of Lazada Open Platform (the official FAQ says to direct further questions there: <https://open.lazada.com/apps/doc/doc?nodeId=29&docId=108149>, read 2026-11-29). If the console offers a support ticket, use it and keep the ticket number. / Gửi qua "Partner Support Center" hoặc menu "Contact Us" của Lazada Open Platform (FAQ chính thức hướng dẫn gửi câu hỏi vào đó, đọc ngày 2026-11-29). Nếu bảng điều khiển có phiếu hỗ trợ thì dùng phiếu và giữ số phiếu.

**Questions in this letter and why / Các câu hỏi và lý do:**

| # | Why we ask / Vì sao hỏi | What the official page says (read 2026-11-29) / Trang chính thức nói gì |
| --- | --- | --- |
| 1 | Can a Vietnam company list a service for local sellers? / Công ty Việt Nam có đăng dịch vụ cho người bán trong nước được không? | After an Enterprise Commercial app goes online, local sellers must subscribe in the Service Market before authorizing (authorization guide, docId 108260). Whether Vietnam is enabled: not found. |
| 2 | Refresh tokens under subscription authorization / Token làm mới khi ủy quyền theo đăng ký | The same page: the access token validity is tied to the subscription and refresh tokens from local sellers' subscription authorization are "unusable". |
| 3 | Self-hosted install and in-house apps / Bản cài tự chủ và ứng dụng nội bộ | The plan's survey (2026-11-03, third-party pages) says in-house apps may not make "ERP, CRM or OMS back-end calls". That wording was **not found** on the official pages read on 2026-11-29. The security guideline (docId 118115, updated 2026-11-13) instead puts a back-end script into an OMS/ERP/CRM database in scope of the security review. |
| 4 | Security review for a shared app that reads masked data / Duyệt bảo mật cho ứng dụng dùng chung chỉ đọc dữ liệu đã che | Order, order item and financial statement data are masked by default; unmasking needs the DataMoat review (docId 108231, updated 2024-07-19). Not found: whether a masked-data-only app needs it, and any yearly re-assessment. |
| 5 | Papers, signer and fees / Giấy tờ, người ký và phí | Registration asks for the legal name, registration number, owner name and a copy of the registration document (docId 121098). Clause 3.2 of the developer agreement lets Lazada charge fees with 7 days' notice. No amount seen. |

---

## English

**To:** Lazada Open Platform, Partner Support Center
**From:** [Full name], [position], [Company legal name], [business registration number], [Open Platform account email]
**Date:** [date]
**Subject:** Questions before registering a shared ERP / accounting app (Enterprises Commercial) for sellers in Vietnam

Dear Lazada Open Platform Partner Support team,

We are [Company legal name], a company registered in Vietnam. We build Ludy, an open-source business system for small businesses in Vietnam. Its accounting module reads, for a seller who authorizes it, the seller's orders, order items, payout statements and transaction fee lines through the Lazada Open Platform API, in read mode, to keep the seller's books. We do not need buyers' names, addresses or contact details, and our design does not store them.

We plan to register one app under an "Enterprises Commercial" partner account that serves many Lazada Vietnam sellers, and also to let a single seller install the same open-source software on its own server with the seller's own self-developed app. Before we apply, we would be grateful for a written answer to the following questions.

1. **Service Market in Vietnam.** Under an "Enterprises Commercial" account, an app that goes online uses "Allow subscribers to authorize", and local sellers must subscribe to the app's service in the Lazada Service Market before they can authorize it. Can a company registered in Vietnam list a service in the Service Market for sellers on Lazada Vietnam? If so, in which service category, is a free service allowed, and what listing or service fees apply, if any?
2. **Tokens under subscription authorization.** Your authorization guide says that for local sellers the access token's validity is tied to the subscription and that refresh tokens generated this way are not usable. How should an app that syncs a seller's orders and payouts on a schedule keep its access over time? What is the validity period, what ends it, and how does the seller renew it?
3. **Self-hosted installs and self-developed apps.** A seller may run our open-source software on a server the seller controls, authorizing it with the seller's own "Self-Developed" app, for that seller's own stores only. Is such a server calling the Open API from an accounting or ERP back-end within the rules for self-developed apps? We have seen a statement that in-house apps must not make "ERP, CRM or OMS back-end calls", but we could not find it on the official pages. If that rule exists, could you point us to the page and tell us how it applies to our case?
4. **Security review for a shared app.** Our shared app would use the default masked data for orders, order items and financial statements. Must such an app pass the DataMoat / security review (application architecture form, penetration test, vulnerability assessment) before it goes online, or only when it requests unmasked data? Is there a periodic re-assessment, and how often? Which fields are masked in practice for amounts and identifiers used in accounting?
5. **Registration details.** Besides the legal business name, business registration number, owner name and a copy of the business registration document, are other documents needed for an Enterprises Commercial account? Who must sign the developer agreement for our company? How long do the account review, the app category review and the go-live review each take today?

We can provide a description of the app's functions, a data-flow diagram and our design documents on request. Please reply to [email address]. Thank you very much for your help.

Yours sincerely,
[Full name], [position]
[Company legal name]

---

## Tiếng Việt

**Kính gửi:** Lazada Open Platform, Partner Support Center
**Từ:** [Họ tên], [chức vụ], [Tên pháp lý của công ty], [mã số doanh nghiệp], [email tài khoản Open Platform]
**Ngày:** [ngày]
**Chủ đề:** Câu hỏi trước khi đăng ký ứng dụng ERP / kế toán dùng chung (Enterprises Commercial) cho người bán tại Việt Nam

Kính gửi đội ngũ Partner Support của Lazada Open Platform,

Chúng tôi là [Tên pháp lý của công ty], công ty đăng ký tại Việt Nam. Chúng tôi xây dựng Ludy, hệ thống quản lý kinh doanh mã nguồn mở cho doanh nghiệp nhỏ tại Việt Nam. Phân hệ kế toán của Ludy, với người bán đã cho phép, chỉ đọc đơn hàng, dòng hàng, bảng kê thanh toán và các dòng phí giao dịch qua API của Lazada Open Platform để ghi sổ kế toán cho người bán. Chúng tôi không cần tên, địa chỉ hay thông tin liên hệ của người mua và thiết kế của chúng tôi không lưu các thông tin đó.

Chúng tôi dự định đăng ký một ứng dụng dưới tài khoản đối tác loại "Enterprises Commercial" phục vụ nhiều người bán Lazada Việt Nam, đồng thời cho phép một người bán riêng lẻ tự cài đặt cùng phần mềm mã nguồn mở đó trên máy chủ của mình, dùng ứng dụng tự phát triển của chính người bán. Trước khi nộp hồ sơ, chúng tôi mong nhận được câu trả lời bằng văn bản cho các câu hỏi sau.

1. **Service Market tại Việt Nam.** Với tài khoản "Enterprises Commercial", ứng dụng lên production sẽ dùng kiểu ủy quyền "cho người đăng ký dịch vụ ủy quyền", và người bán trong nước phải đăng ký dịch vụ của ứng dụng trong Lazada Service Market trước khi ủy quyền. Công ty đăng ký tại Việt Nam có được đăng dịch vụ trong Service Market cho người bán trên Lazada Việt Nam không? Nếu có, thuộc nhóm dịch vụ nào, có được đăng dịch vụ miễn phí không, và nếu có thì phí niêm yết hay phí dịch vụ là bao nhiêu?
2. **Token khi ủy quyền theo đăng ký.** Hướng dẫn ủy quyền của Lazada ghi rằng với người bán trong nước, thời hạn access token gắn với thời hạn đăng ký dịch vụ và refresh token sinh ra theo cách này không dùng được. Ứng dụng đồng bộ đơn hàng và thanh toán của người bán theo lịch thì nên giữ quyền truy cập thế nào? Thời hạn là bao lâu, điều gì làm nó chấm dứt, và người bán gia hạn ra sao?
3. **Bản cài tự chủ và ứng dụng tự phát triển.** Người bán có thể chạy phần mềm mã nguồn mở của chúng tôi trên máy chủ do người bán quản lý, ủy quyền bằng ứng dụng "Self-Developed" của chính người bán, chỉ cho các gian hàng của người bán đó. Việc một máy chủ như vậy gọi Open API từ hệ thống kế toán hoặc ERP có nằm trong quy định cho ứng dụng tự phát triển không? Chúng tôi từng thấy nội dung nói ứng dụng nội bộ không được thực hiện "ERP, CRM hoặc OMS back-end calls" nhưng không tìm thấy trên các trang chính thức. Nếu quy định đó có, xin chỉ giúp trang áp dụng và cách áp dụng cho trường hợp của chúng tôi.
4. **Duyệt bảo mật cho ứng dụng dùng chung.** Ứng dụng dùng chung của chúng tôi dùng dữ liệu đã che theo mặc định đối với đơn hàng, dòng hàng và bảng kê tài chính. Ứng dụng như vậy có phải qua duyệt DataMoat / bảo mật (biểu mẫu kiến trúc ứng dụng, kiểm thử xâm nhập, đánh giá lỗ hổng) trước khi lên production không, hay chỉ khi xin dữ liệu không che? Có đánh giá lại định kỳ không và bao lâu một lần? Trên thực tế các trường số tiền và mã định danh dùng cho kế toán bị che như thế nào?
5. **Chi tiết đăng ký.** Ngoài tên pháp lý, mã số doanh nghiệp, tên chủ doanh nghiệp và bản sao giấy đăng ký kinh doanh, tài khoản Enterprises Commercial có cần giấy tờ nào khác không? Ai phải ký thỏa thuận nhà phát triển cho công ty chúng tôi? Hiện nay việc duyệt tài khoản, duyệt nhóm ứng dụng và duyệt go-live mỗi bước mất bao lâu?

Chúng tôi có thể cung cấp mô tả chức năng ứng dụng, sơ đồ luồng dữ liệu và tài liệu thiết kế khi được yêu cầu. Xin trả lời vào [địa chỉ email]. Chân thành cảm ơn sự hỗ trợ của quý vị.

Trân trọng,
[Họ tên], [chức vụ]
[Tên pháp lý của công ty]
