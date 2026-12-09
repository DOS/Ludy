# Phí quản lý quảng cáo Ludy Cloud và cơ chế tính chi tiêu minh bạch (Tóm tắt cho JOY)

> Bản tóm tắt tiếng Việt của đặc tả kỹ thuật [ads-management-fee.md](ads-management-fee.md), ngày 2026-12-09, theo quyết định của chủ sở hữu (JOY, 2026-12-09) tại issue [#7747](https://github.com/DOS/Ludy/issues/7747). Tài liệu liên quan: [kế hoạch Ludy Ads](ads.vi.md), [chạy quảng cáo từ Ludy](ads-write.vi.md) và [ADR-0027 (tách lõi mã nguồn mở và Ludy Cloud)](../adr/0027-oss-core-and-crove-cloud.md).

## 1. Bảng giá đã được JOY duyệt

### Ludy Cloud (Ludy Engage Ads)
- **Miễn phí 0 đồng** cho **5.000.000 đồng đầu tiên/tháng** chi tiêu quảng cáo do Ludy quản lý.
- **Thu 3%** trên phần chi tiêu quảng cáo do Ludy quản lý **vượt mốc 5.000.000 đồng/tháng**.
- **Trần phí tối đa 5.000.000 đồng/tháng** cho mỗi doanh nghiệp (tổ chức), dù ngân sách quảng cáo có lớn hơn bao nhiêu (chạm trần từ mức chi tiêu 171.666.667 đồng/tháng trở lên).
- **Kỳ thu phí:** Thu sau theo từng tháng trên Ludy Cloud / `DOS.Me`, chỉ tính sau khi nền tảng quảng cáo (Meta, Google) chốt số liệu đối soát.
- **Đã bao gồm AI quảng cáo:** Tặng kèm hạn mức dùng AI hỗ trợ tạo chiến dịch, viết nội dung và báo cáo quảng cáo, có trần sử dụng hợp lý chống lạm dụng.

### Bản tự cài đặt (Self-host, mã nguồn mở AGPL-3.0)
- **Miễn phí 0 đồng mãi mãi**, không thu phí quản lý quảng cáo, không gắn bất kỳ hệ thống thu phí hay tài khoản DOS nào (`docker compose up` chạy độc lập hoàn toàn theo [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md)).

### Ví dụ mức phí hàng tháng trên Ludy Cloud

| Chi tiêu quảng cáo do Ludy quản lý (đồng/tháng) | Phần vượt mốc 5 triệu (đồng) | Tỷ lệ thực tế | Phí quản lý Ludy Cloud (đồng/tháng) |
| --- | --- | --- | --- |
| 0 | 0 | 0,00% | 0 |
| 5.000.000 | 0 | 0,00% | 0 |
| 10.000.000 | 5.000.000 | 1,50% | 150.000 |
| 50.000.000 | 45.000.000 | 2,70% | 1.350.000 |
| 100.000.000 | 95.000.000 | 2,85% | 2.850.000 |
| 171.666.667 | 166.666.667 | 2,91% | 5.000.000 (chạm trần) |
| 500.000.000 | 495.000.000 | 1,00% | 5.000.000 (chạm trần) |

Toàn bộ phép tính tiền đều dùng thư viện số thập phân chính xác (`decimal.js`) và số nguyên đồng Việt Nam, làm tròn chuẩn, không bao giờ dùng số thực dấu phẩy động của máy tính để tránh sai lệch.

## 2. Cách xác định chi tiêu được tính phí (Minh bạch, không tính oan)

- **Chỉ tính chiến dịch tạo hoặc bật qua Ludy:** Hệ thống đối chiếu bảng chi tiêu ngày đã chốt (`ludy_ads.ad_spend_day`) với sổ ghi nhận chiến dịch do Ludy khởi chạy (`ludy_ads.ad_launch` và `ludy_ads.ad_object`).
- **Loại trừ hoàn toàn chiến dịch chạy ngoài:** Mọi chiến dịch khách hàng tự tạo trực tiếp trên trình quản lý của Meta, Google hay TikTok sẽ không có trong sổ khởi chạy của Ludy nên được loại ra (phí 0%), nhưng vẫn hiển thị riêng trên màn hình để khách đối chiếu minh bạch.
- **Tài khoản ngoại tệ (USD và tiền tệ khác):** Bản mã nguồn mở Ludy luôn giữ nguyên tiền tệ gốc của tài khoản quảng cáo, không tự đổi. Khi lập hóa đơn trên Ludy Cloud / `DOS.Me`, chi tiêu ngoại tệ đã chốt sẽ được quy đổi sang đồng Việt Nam theo một tỷ giá tham chiếu cố định công khai (tỷ giá bán ra cuối ngày làm việc cuối cùng của tháng chốt sổ) và ghi rõ tỷ giá này trên hóa đơn để khách kiểm tra lại được.
- **Chốt số sau 28 ngày và hoàn bù (credit memo):** Meta có thể điều chỉnh số liệu chi tiêu trong vòng 28 ngày (do lọc lượt nhấp không hợp lệ hoặc hoàn tiền quảng cáo). Ludy Cloud chỉ lập hóa đơn sau khi qua cửa sổ chốt 28 ngày. Nếu sau khi xuất hóa đơn mà Meta hoặc Google hoàn tiền quảng cáo làm giảm chi tiêu tháng trước, `DOS.Me` sẽ tự động tính lại chênh lệch và tạo phiếu giảm trừ (credit memo) khấu trừ vào kỳ sau. Nếu có điều chỉnh tăng muộn, tổng phí của tháng đó vẫn không bao giờ vượt trần 5.000.000 đồng.

## 3. Tách rạch ròi mã nguồn mở và Ludy Cloud

- **Kho mã nguồn mở `DOS/Ludy` (AGPL-3.0):** Chỉ cung cấp dữ liệu đối chiếu chỉ đọc (chi tiêu do Ludy quản lý so với chi tiêu chạy ngoài) qua API chỉ đọc (`#7749`) và giao diện minh bạch cho người dùng. Không chứa bảng giá, không chứa mã thu tiền, không khóa tính năng.
- **Hệ thống thu phí Ludy Cloud / `DOS.Me` (`DOS/DOS.Me#2363`):** Đọc số liệu đã chốt từ API chỉ đọc, áp công thức tính phí, quy đổi ngoại tệ nếu có, xuất hóa đơn điện tử, trừ ví/thẻ, xử lý phiếu giảm trừ và cập nhật hạn mức AI cho từng doanh nghiệp.

## 4. Hạn mức AI quảng cáo đi kèm (chống lạm dụng)

- Để doanh nghiệp nhỏ không lo phát sinh hóa đơn AI riêng khi dùng trợ lý quảng cáo, chi phí AI được gộp vào gói quản lý và đi qua bộ đếm ngân sách AI có sẵn của hệ thống (`ai-meter`).
- **Chống lạm dụng ở mức chi tiêu 0 đồng:** Mỗi doanh nghiệp có sẵn một hạn mức AI cơ bản hàng tháng (tương đương 100.000 đồng chi phí tính toán AI/tháng) để thử nghiệm và tạo các chiến dịch đầu tiên.
- **Tự động mở rộng theo chi tiêu thật:** Khi chi tiêu quảng cáo đã chốt qua Ludy tăng lên, hạn mức AI được cộng thêm 0,5% trên chi tiêu đã chốt, tối đa 1.000.000 đồng chi phí AI/tháng.
- **Tắt AI vẫn dùng bình thường và con người luôn duyệt tiền:** Khi hết hạn mức AI hoặc khi tắt AI, toàn bộ tính năng tạo nháp thủ công, duyệt, chạy, tạm dừng, nút dừng khẩn cấp và xem báo cáo vẫn hoạt động bình thường. AI chỉ tạo bản nháp và ghi chú; con người vẫn bắt buộc phải duyệt (kèm xác thực hai lớp) trước mọi thao tác tiêu tiền.

## 5. Danh mục kiểm tra bắt buộc trước khi bật thu phí thật

Chưa được bật thu tiền thật trên Ludy Cloud cho đến khi hoàn tất xác nhận các mục sau:

1. **Thuế GTGT và hóa đơn điện tử (Kế toán `#61`):** Xác nhận thuế suất GTGT áp dụng (8% hay 10%) và cách ghi nội dung hóa đơn cho "phí dịch vụ quản lý quảng cáo" của DOS, tách bạch hoàn toàn với tiền quảng cáo khách hàng trả trực tiếp cho Meta/Google.
2. **Ranh giới dịch vụ phần mềm và đại lý quảng cáo (Kế toán `#61` và Luật sư):** Xác nhận điều khoản dịch vụ nêu rõ DOS là nhà cung cấp phần mềm SaaS thu phí quản lý, không phải đơn vị thu hộ/chi hộ tiền quảng cáo.
3. **Điều khoản nền tảng Meta (Luật sư và JOY):** Rà soát điều khoản Meta Platform Terms và Marketing API để chắc chắn mô hình thu phí theo tỷ lệ chi tiêu có trần không vi phạm quy định sử dụng dữ liệu nền tảng và quá trình duyệt ứng dụng (App Review).
4. **Google Ads API và chứng nhận CASA (Luật sư và JOY):** Hiện tại Google Ads ở v1 đi theo hướng khách tự mang Google Cloud project nên chưa thu phí Cloud. Trước khi bật thu phí trên Google Ads sau này, cần rà soát điều khoản Google Ads API và yêu cầu kiểm định an ninh CASA.
5. **Điều khoản dịch vụ Ludy Cloud Ads (Luật sư và JOY):** Công bố rõ cho khách hàng mốc miễn phí 5 triệu, mức 3%, trần 5 triệu, nguồn tỷ giá quy đổi ngoại tệ, quy tắc chốt 28 ngày, hoàn bù và trần sử dụng AI hợp lý.
6. **Bảo vệ dữ liệu cá nhân (PDPL) và lưu trữ sổ sách (Luật sư):** Xác nhận việc giữ bản chụp tổng hợp hóa đơn trên `DOS.Me` (chỉ có số liệu doanh nghiệp, không có dữ liệu cá nhân người dùng cuối) phù hợp với luật lưu trữ kế toán Việt Nam và cơ chế xóa dữ liệu của Meta.

## 6. Thứ tự triển khai tiếp theo

1. **`#7747` (tài liệu này):** Hoàn tất bản thiết kế chuẩn tiếng Anh và tiếng Việt.
2. **`#7748`:** Đưa bảng giá Ludy Engage Ads minh bạch lên trang chủ `ludy.vn`.
3. **`#7749`:** Xây dựng API chỉ đọc `GET /api/orgs/:orgId/ads/managed-spend?month=YYYY-MM` và giao diện hiển thị chi tiêu Ludy quản lý so với chạy ngoài trong `DOS/Ludy`.
4. **`DOS/DOS.Me#2363`:** Xây dựng bộ thu thập số liệu, tính phí, xuất hóa đơn và điều chỉnh hạn mức AI trên `DOS.Me` (chỉ bật thu tiền thật sau khi hoàn tất mục 5).
