# Casso làm nguồn giao dịch ngân hàng thứ ba: các trang công khai nói gì và thiết kế (#5492)

Trạng thái: **nghiên cứu và thiết kế, chưa xây gì, chưa ký gì, chưa tạo tài khoản, chưa gọi thử.** Đọc ngày 2026-11-30, chỉ từ các trang công khai, qua một công cụ đọc trang trả về bản trích. Bản đầy đủ có dẫn nguồn từng điều (tiếng Anh): [bank-feed-casso-2026-11.md](bank-feed-casso-2026-11.md). Liên quan: [ADR-0039](../adr/0039-bank-feed-connectors.md), [#5492](https://github.com/DOS/Ludy/issues/5492), và bản so sánh SePay với Casso ngày 2026-11-29: [bank-feed-aggregators-2026-11.vi.md](bank-feed-aggregators-2026-11.vi.md).

## Đề xuất

**Casso đáng làm adapter thứ ba, nhưng chưa viết dòng code nào cho tới khi trả lời được hai câu hỏi chặn (bên dưới).**

- **Casso thêm được gì.** Các ngân hàng mà Tingee và SePay (đã xây) chưa có: **Agribank, Eximbank, Techcombank, Timo, LPBank.** Techcombank là cái quan trọng nhất với doanh nghiệp nhỏ. Bốn trong năm ngân hàng này đọc kiểu RPA (Casso tự đăng nhập theo lịch), nên dòng giao dịch về theo lịch, không tức thì.
- **Casso có điểm tốt hơn SePay:** API V3 có "phạm vi quyền" (scope) thật. Chỉ cần bật hai quyền đọc (`flow:account:read` và `flow:transaction:read`), trong khi mã API của SePay có toàn quyền.
- **Người bán tốn gì.** Không thấy gói miễn phí (SePay có 50 giao dịch đến mỗi tháng). Có 14 ngày dùng thử với 100 giao dịch thật, sau đó chỉ có gói năm, "không hoàn tiền", không có gói tháng. Số tiền cụ thể không hiện ra trong trang. Ludy không trả gì, không ký gì nếu người bán tự mang thông tin kết nối của mình.
- **Không xây trên API V2:** từ hết 30/11/2026 Casso không cấp thêm mã V2, máy chủ V2 dừng ngày 01/04/2027 (trang tài liệu V2 ghi 31/12/2026, hai nguồn lệch nhau). Mọi thiết kế dưới đây là V3.

## Hai câu hỏi chặn, cần người làm

1. **Tài khoản Casso thật của người bán dùng API nào?** Trang Open Platform của Casso có một đoạn văn bản dành cho AI nói "không dùng Casso Flow `/flow/v3`, dùng `/bank/v1/transactions`", trong khi tài liệu Flow V3 lại mô tả `/flow/v3` là API của tài khoản Casso Flow của doanh nghiệp. Có thể là hai sản phẩm khác nhau. Cũng chưa biết bất kỳ tài khoản Casso nào có tự tạo được "ứng dụng" chỉ với hai quyền đọc, không cần ai duyệt không. **Người làm: chủ sở hữu tạo một tài khoản Casso thử (việc chỉ người làm được); điều phối viên chạy kiểm tra.**
2. **Hỏi Casso bằng văn bản:** người bán có được đưa thông tin kết nối (app id, app secret) và webhook của mình cho phần mềm bên thứ ba (Ludy) mà không cần Casso ký gì với chủ phần mềm không? Điều khoản của Casso (bản 09/08/2021) không nói thẳng; khoản 2.2, 9.3 và 9.6 dồn việc dùng và rủi ro lên khách hàng. Giống điều kiện ADR-0039 đặt cho Tingee và cho SePay. Nên hỏi luôn: một ứng dụng Open Platform có phục vụ nhiều khách hàng không, có duyệt không, có hợp đồng nhà phát triển không. **Người làm: chủ sở hữu (hoặc điều phối viên thay mặt).**

## Người bán tự làm gì (không cần hợp đồng với Ludy)

1. Tạo tài khoản Casso cho doanh nghiệp, liên kết ngân hàng, dùng thử hoặc mua gói năm (tiền của người bán).
2. Trong Casso Open Platform, tạo một ứng dụng và chỉ bật hai quyền đọc, chép `app_id` và `app_secret`.
3. Trong Ludy, kết nối "Casso" với hai giá trị đó, rồi gắn từng tài khoản vào sổ như với Tingee và SePay.
4. Tùy chọn (để dòng giao dịch về trong vài phút thay vì chờ lần kéo hằng ngày): trong Casso tạo **Webhook V2** (không dùng loại "Webhook" thường) trỏ về địa chỉ Ludy đưa, rồi dán mã bí mật Casso sinh ra vào Ludy.

## Thiết kế, tóm tắt

Mô hình: adapter SePay và Tingee đã có, cổng `BankFeedProvider` đủ chung nên không phải đổi hành vi dùng chung trước.

- **Chỉ đọc, ba đường gọi:** lấy token, danh sách tài khoản, giao dịch của từng tài khoản. Không gọi đồng bộ, webhook hay thông tin người dùng. Có kiểm thử đọc mã nguồn để giữ như vậy.
- **Token Casso sống khoảng 15 phút** và chỉ nằm trong bộ nhớ tiến trình nền, không lưu ở đâu. Thông tin kết nối được mã hóa theo từng công ty, chỉ tiến trình nền mở ra.
- **Kéo giao dịch theo cửa sổ ngày có chồng lấn 2 ngày** (API Casso chỉ có số trang và khoảng ngày, không có con trỏ). Số tiền giữ dạng chuỗi số thập phân. Khóa dòng là mã tham chiếu của ngân hàng.
- **Lỗi của Casso có thể đến kèm HTTP 200**, chỉ khác mã trong nội dung, nên adapter đọc cả mã lỗi trong nội dung. Gói hết hạn (mã 402) cần thông báo riêng "hãy gia hạn gói Casso" vì kết nối lại không giải quyết được.
- **Webhook chỉ là tín hiệu** (như ADR-0039): không lưu giao dịch nào từ nội dung webhook, chỉ làm Ludy đi kéo lại. Mỗi ngày vẫn kéo một lần nên webhook chậm hoặc mất không làm mất giao dịch. Chữ ký của Casso (SHA-512, sắp xếp lại khóa JSON rồi mới ký) **không kiểm được trên byte gốc** như SePay, nên nếu tái tạo chuỗi JSON lệch một chút thì mất một tín hiệu, không mất giao dịch. Loại webhook thường (chỉ gửi mã bí mật trong một header, không ký) bị từ chối vì có thể bị phát lại.
- **Mặc định tắt**, chỉ bật khi máy chủ khai báo. `docker compose up` không cần dịch vụ nào.
- **Phần AI:** không thêm lời gọi mô hình nào. Ly (Kế toán) đề xuất khớp lệnh từ các dòng mới y như từ dòng sao kê; một người duyệt; chạy được khi tắt AI.
- **Sáu lát cắt (C0 đến C5), mỗi lát một PR:** C0 các việc của người (hai câu hỏi chặn, tài khoản thử); C1 adapter và bản giả theo hình dạng đã ghi; C2 nối dây và cờ cấu hình (`BANK_FEED_CASSO`, mặc định tắt); C3 webhook; C4 màn hình và hướng dẫn song ngữ; C5 chạy thử trong môi trường thử trước khi mở cho công ty thật. Không lát nào cần chờ lát S0 nào khác, vì S0 của SePay đã gộp.

## Chưa kiểm chứng (nhiều điểm các trang công khai nói lệch nhau)

Mọi số liệu đọc từ bản trích của trang công khai, chưa gọi thử Casso lần nào. Các điểm lệch nhau hoặc chưa rõ, phải kiểm tra trong một lần chạy thử trước khi gộp code: ngày dừng V2 (31/12/2026 hay 01/04/2027); giới hạn số lần gọi mỗi phút theo gói (hai trang cho hai bảng khác nhau); API nào là của tài khoản thật (hai đoạn văn bản lệch nhau); chữ ký webhook ký toàn bộ nội dung hay chỉ phần `data`, và có phải HMAC không; dấu của số tiền chi ra; múi giờ của giờ giao dịch; ngân hàng RPA đăng nhập thế nào (có phải Casso giữ mật khẩu internet banking của người bán không); giá từng gói và gói nào có API. Điều khoản của Casso giữ dữ liệu tối đa 30 ngày sau khi chấm dứt và cho phép dùng thông tin suy ra để nghiên cứu; chính sách riêng tư không nói về dữ liệu giao dịch ngân hàng. Bản đầy đủ liệt kê bảy việc cần người xác nhận, người làm và lý do.
