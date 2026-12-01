# Nguồn giao dịch ngân hàng thứ hai: so sánh SePay và Casso (#5492)

Trạng thái: **nghiên cứu và thiết kế, chưa xây gì, chưa ký gì.** Đọc ngày 2026-11-29, chỉ từ các trang công khai (không đăng nhập, không gọi thử). Bản đầy đủ có dẫn nguồn từng điều: [bank-feed-aggregators-2026-11.md](bank-feed-aggregators-2026-11.md) (tiếng Anh). Liên quan: [ADR-0039](../adr/0039-bank-feed-connectors.md), [#2045](https://github.com/DOS/Ludy/issues/2045), [#5492](https://github.com/DOS/Ludy/issues/5492).

## Đề xuất

**Chọn SePay làm adapter thứ hai. Casso để sau**, khi Casso trả lời một câu hỏi (bên dưới).

- **Vì sao SePay trước:**
  - Người bán tự tạo mã API (token) và webhook của chính mình trong trang quản trị SePay, các trang công khai không nêu bước phê duyệt nào. Cách này giống Tingee: mỗi công ty tự mang thông tin kết nối của mình, Ludy không ký hợp đồng đối tác.
  - Chữ ký webhook được mô tả rõ: HMAC-SHA256 trên chuỗi `<dấu thời gian>.<nội dung gốc>`, hạn 5 phút. Khớp với đường webhook riêng cho từng kết nối đã làm cho Tingee.
  - API kéo giao dịch có lọc theo ngày, theo `since_id`, mỗi trang tối đa 100 dòng.
  - Đọc trực tiếp từ API của 12 ngân hàng (Vietcombank, BIDV, VietinBank, MB, ACB, VPBank, TPBank, Sacombank, MSB, OCB, KienlongBank, Shinhan), hỗ trợ cả tài khoản cá nhân lẫn doanh nghiệp. Bổ sung cho Tingee các ngân hàng Vietcombank, BIDV, MB, Sacombank, MSB, KienlongBank, Shinhan.
  - Gói miễn phí 50 giao dịch đến mỗi tháng đã gồm webhook và API. Người bán trả tiền cho SePay nếu cần nhiều hơn, Ludy không trả gì.
- **Vì sao chưa chọn Casso:**
  - API V2 (loại có mã do người bán tự tạo) sắp dừng: từ hết 30/11/2026 không tạo thêm mã V2, máy chủ V2 dừng ngày 01/04/2027 (trang tài liệu ghi 31/12/2026, hai nguồn lệch nhau).
  - API V3 bắt buộc tạo "ứng dụng" trên Casso Open Platform và mỗi token chỉ ứng với một doanh nghiệp. Các trang công khai **không nói** một ứng dụng có phục vụ được nhiều khách hàng không, Casso có duyệt ứng dụng không, có hợp đồng nhà phát triển không.
  - API kéo giao dịch không có con trỏ (chỉ số trang và khoảng ngày), bảng giá không hiện ra trong trang công khai, tám ngân hàng đọc kiểu RPA (tự động đăng nhập theo lịch) mà không trang nào nói cách đăng nhập.
- **Hợp đồng hoặc thanh toán cho Ludy:** không có, trên đường đề xuất. Mỗi người bán tự đồng ý điều khoản SePay và tự trả gói của mình. Nếu muốn Ludy Cloud giữ **một tài khoản đối tác** (SePay Bank Hub hoặc ứng dụng OAuth2, SePay nói "phải liên hệ SePay để được duyệt") thì cần duyệt và có thể có hợp đồng: đó là quyết định của chủ sở hữu, và thiết kế này không cần tới.

## Cần chủ sở hữu quyết định (3 việc)

1. **Chọn SePay làm adapter thứ hai, không tốn phí của Ludy?** Đề xuất: có. Nếu chưa trả lời, việc thiết kế vẫn xong nhưng chưa có dòng code nào.
2. **Hỏi SePay bằng văn bản** xem người bán có được đưa mã API và webhook của mình cho phần mềm bên thứ ba (Ludy) mà không cần SePay ký gì với chủ phần mềm không. Điều khoản của SePay không nói thẳng (khoản 16.1(b) cho phép chuyển dữ liệu cho bên thứ ba mà khách hàng cho phép; khoản 21.3 cấm chuyển nhượng thỏa thuận). Giống điều kiện ADR-0039 đặt ra cho Tingee. **Người làm: chủ sở hữu (hoặc điều phối viên thay mặt).** Có sẵn bản thư nháp trong issue. Trong lúc chờ, adapter được xây như một gói riêng mà phần lõi không mặc định nạp.
3. **Chấp nhận rủi ro mã API v2 của SePay "không có phạm vi quyền"** (mã có toàn quyền, theo trang của SePay)? Ludy chỉ gọi hai đường đọc và có kiểm thử đọc mã nguồn để giữ như vậy, mã được mã hóa theo từng công ty và chỉ tiến trình nền mở ra. Nhưng nếu mã bị lộ thì phạm vi rộng hơn "chỉ đọc". Đề xuất: chấp nhận, ghi rõ trong hướng dẫn cho người bán, và kiểm tra trong môi trường thử của SePay mã đó làm được gì ngoài việc đọc. **Người làm: điều phối viên, trên máy thử, với mã thử do chủ sở hữu tạo.**

Việc không chặn: hỏi Casso (một ứng dụng có phục vụ nhiều khách hàng không, có duyệt không, có hợp đồng nhà phát triển không). Kế toán (#61) đối chiếu các dòng thật đầu tiên với sao kê của cùng tài khoản.

## Thiết kế, tóm tắt

Mô hình: adapter Tingee. Chỉ thêm các tệp mới ở gói `packages/bank-feed`, cổng `BankFeedProvider` hiện có đã đủ chung.

- **Chỉ đọc.** Hai đường gọi: danh sách tài khoản và danh sách giao dịch. Không gọi hoàn tiền, đơn thanh toán, VA, webhook.
- **Kéo theo cửa sổ ngày có chồng lấn 2 ngày** (như Tingee), lần đầu 31 ngày. Khóa dòng là mã tham chiếu của ngân hàng, nên giao dịch về qua webhook rồi lại có trong sao kê tháng sau vẫn chỉ lưu một lần.
- **Webhook chỉ là tín hiệu** (như ADR-0039): không lưu giao dịch nào từ nội dung webhook, chỉ làm Ludy đi kéo lại ngay. Mỗi ngày vẫn kéo một lần nên webhook chậm hoặc mất không làm mất giao dịch.
- **Mặc định tắt.** `docker compose up` không cần dịch vụ ngân hàng nào; chỉ bật khi máy chủ khai báo và có khóa mã hóa thông tin kết nối.
- **Phần AI:** không thêm lời gọi mô hình nào. Ly (Kế toán) đề xuất khớp lệnh từ các dòng mới y như từ dòng sao kê; một người duyệt; tính năng chạy được khi tắt AI.
- **Sáu lát cắt (S0 đến S5)**, mỗi lát một PR: S0 làm cho phần đang gắn cứng với Tingee (tên header webhook, nội dung trả lời, bảng ngày kéo đầu tiên, lệnh kết nối) thành theo từng nhà cung cấp, không đổi hành vi; S1 adapter và bản giả theo hình dạng đã ghi; S2 nối dây và cờ cấu hình; S3 webhook; S4 màn hình và hướng dẫn song ngữ; S5 chạy thử trong môi trường thử của SePay trước khi mở cho công ty thật. S0 chạm `apps/kernel/src/http.ts` (đường được bảo vệ) nên có rà soát bảo mật.

## Chưa kiểm chứng

Mọi số liệu trên đọc từ trang công khai qua một công cụ đọc trang trả về bản trích, chưa gọi thử SePay hay Casso lần nào. Các điểm thiết kế dựa vào (chuỗi ký, hạn 5 phút, `since_id`, mã tham chiếu có luôn khác rỗng không, tài khoản chỉ nhận qua VA) phải kiểm tra lại trong môi trường thử của SePay trước khi gộp code. Bản đầy đủ liệt kê từng việc, người làm và lý do.
