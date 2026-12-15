# Liên kết sâu giữa các ứng dụng (Cross-App Deep Linking): Bản thiết kế cho chủ sở hữu

> **Trạng thái: Bản nháp chờ PO nghiệm thu.** Anh JOY đã duyệt phạm vi và thứ tự ưu tiên Đợt 1 ngày 2026-12-15. Issue: [#9093](https://github.com/DOS/Ludy/issues/9093). Tuyến: `line:platform`, `priority:P1`.
>
> Bản kế hoạch chi tiết tiếng Anh: [cross-app-deep-linking.md](cross-app-deep-linking.md). Tham chiếu: [ADR-0050](../adr/0050-quote-acceptance-sales-order-and-accounting-handoff.md), [kế hoạch Quảng cáo](ads.md), [kế hoạch Báo giá CRM](crm-quotes.md), [kế hoạch eSign](esign.md), [Analytics V1](analytics-v1.md), [DESIGN.md](../../DESIGN.md) mục 1.1.

Giải thích nhanh thuật ngữ (lần đầu dùng):
- **Đề xuất (`proposal`):** một bút toán soạn sẵn nằm ở "Chờ duyệt"; chỉ khi người có quyền bấm Duyệt thì mới ghi vào sổ.
- **Truy vấn chỉ đọc (`query`):** một ứng dụng hỏi ứng dụng khác một con số, không sửa gì của ứng dụng kia.
- **Bảng liên kết (`link table`):** một bảng nhỏ ghi "hóa đơn quảng cáo X đã thành chứng từ Y", để không ghi sổ hai lần.

## 1. Vì sao làm

Mỗi tháng, doanh nghiệp nhỏ đều khép hai vòng tiền: **trả tiền quảng cáo** (phải ghi chi phí) và **bán hàng** (báo giá, ký, đặt cọc, hóa đơn, thu tiền). Ludy đã có đủ dữ liệu của cả hai vòng nhưng nằm rời ở từng ứng dụng, nên chủ doanh nghiệp vẫn phải gõ lại hóa đơn quảng cáo vào Kế toán và mở Tài chính để xem khách đã trả tiền chưa.

Nguyên tắc chung cho mọi phần:
- Mọi thay đổi đi qua một đường ghi duy nhất; ứng dụng này không bao giờ ghi vào bảng của ứng dụng khác.
- Mọi khoản tiền vào sổ đều là **đề xuất do người duyệt**; AI không tự ghi sổ.
- Tắt AI vẫn chạy đủ: bút toán do code tính sẵn, AI chỉ thêm một dòng giải thích (tính vào ngân sách AI).
- Không thêm chi tiêu, không tự gửi tin nhắn cho khách, không đổi ai được duyệt.

## 2. Đã có gì (đang chạy trên `dev`)

- Lương, cộng tác viên, công tác phí từ Nhân sự sang Kế toán dưới dạng đề xuất.
- Báo giá CRM được chấp nhận thành đơn hàng, rồi "Lập hóa đơn" ra bản nháp hóa đơn điện tử (ADR-0050).
- Tiền cọc VietQR trên hợp đồng eSign đã ký được gợi ý khớp với dòng sao kê ngân hàng.
- Biên bản nghiệm thu dự án ký xong thì cập nhật bên Dự án.
- Hóa đơn của nền tảng quảng cáo đã được đồng bộ về Ludy theo từng tài khoản quảng cáo.

## 3. Năm khoảng trống

1. **Quảng cáo sang Kế toán** (Đợt 1A): hóa đơn quảng cáo chưa bao giờ được ghi sổ tự động.
2. **CRM, eSign sang Kế toán và chiều ngược lại** (Đợt 1B): báo giá đã ký không dẫn tới chấp nhận, đơn hàng và hóa đơn; CRM và Hộp thư không thấy khách đã trả tiền chưa.
3. **eSign sang Dự án và hóa đơn theo mốc** (Đợt 2A).
4. **Thẻ khách hàng 360 độ trong Hộp thư và kích hoạt Email Marketing theo sự kiện** (Đợt 2B).
5. **Lãi lỗ, ROAS, CAC, LTV xuyên ứng dụng** (Đợt 2C, thuộc Analytics V1).

## 4. Đợt 1A: Hóa đơn quảng cáo thành đề xuất ghi sổ

Người dùng sẽ thấy: trong Tài chính > Mua hàng có mục "Hóa đơn quảng cáo chưa hạch toán (3)". Bấm vào một hóa đơn, Ludy mở sẵn phiếu kế toán: Nợ tài khoản chi phí đã cấu hình cho tài khoản quảng cáo (mặc định 6421 theo Thông tư 133), Có 331 cho nền tảng là nhà cung cấp, ngày theo ngày hóa đơn, kèm file PDF. Người dùng kiểm tra rồi gửi duyệt; người duyệt bấm Duyệt thì mới ghi sổ.

- **Không ghi hai lần:** đề xuất thứ hai cho cùng hóa đơn bị chặn ngay; nếu hai đề xuất lọt qua cùng lúc, bảng liên kết chặn lần ghi sổ thứ hai. Đảo bút toán thì hóa đơn được giải phóng để ghi lại.
- **Hóa đơn ngoại tệ (USD):** bắt buộc người dùng xác nhận tỷ giá (Ludy gợi ý từ trung tâm tỷ giá); AI không bao giờ tự đặt tỷ giá.
- **Giấy báo giảm (credit memo):** ghi bút toán chiều ngược lại.
- **Phân quyền pháp nhân:** người chỉ được xem pháp nhân A thì không thấy hóa đơn của pháp nhân B.
- **Ly (đồng nghiệp AI kế toán)** chỉ thêm một dòng giải thích và cảnh báo khi số tiền lệch hơn 5% so với chi tiêu đã đồng bộ trong tháng (con số do code tính).

## 5. Đợt 1B: Báo giá, eSign, Kế toán và trạng thái thu tiền

ADR-0050 giữ nguyên: việc chấp nhận báo giá luôn do người bấm, không AI nào tự chấp nhận.

- **Báo giá đã ký:** màn hình Báo giá và Thương vụ hiện "Khách đã ký báo giá". Một nút "Ghi nhận khách chấp nhận" tạo đơn hàng, ghi nhận cách chấp nhận là "eSign" và lưu hợp đồng đã ký làm căn cứ, rồi mời "Lập hóa đơn" ngay trên cùng màn hình. Phát hành hóa đơn vẫn do Kế toán duyệt.
- **Tiền cọc:** khi khớp tiền cọc VietQR với sao kê, phiếu thu gợi ý sẵn Nợ 112 / Có 131 đúng tên khách, đúng số tiền cọc đã chốt lúc ký.
- **Trạng thái thu tiền quay về CRM:** thẻ thương vụ và khung khách hàng trong Hộp thư hiện nhãn "Đã thu", "Còn nợ 12.000.000 đ" hoặc "Quá hạn 5 ngày". Con số dùng đúng quy tắc của báo cáo tuổi nợ, nên không bao giờ mâu thuẫn với Tài chính. Không tạo bảng trạng thái mới; khi khách có khoản chưa rõ ngày, nhãn ghi là ước tính. Người không được xem toàn bộ sổ thì không thấy nhãn.
- **Dy (đồng nghiệp AI CRM)** có thể soạn sẵn tin nhắc thanh toán lịch sự từ các con số trên; người dùng tự bấm gửi.

## 6. Đợt 2 (đã xác định phạm vi, chưa làm trong Đợt 1)

- **2A:** hợp đồng báo giá ký xong thì gợi ý "Tạo dự án từ mẫu"; biên bản nghiệm thu ký xong thì gợi ý bản nháp hóa đơn theo mốc.
- **2B:** thẻ khách hàng 360 độ (công nợ, hợp đồng, dự án, chiến dịch email) trong Hộp thư; đưa khách vào chuỗi email khi chốt thương vụ, ký xong hợp đồng hoặc xong dự án, vẫn giữ kiểm tra hủy đăng ký và đồng ý nhận tin.
- **2C:** Analytics V1 dùng chi phí quảng cáo đã ghi sổ (1A) và doanh thu đã thu (1B) để tính lãi lỗ, ROAS, CAC, LTV.

## 7. Thứ tự làm (mỗi dòng là một issue, một PR)

| # | Phần việc | PO phụ trách | Cần làm trước | Có migration |
| --- | --- | --- | --- | --- |
| 1A-1 | Truy vấn đọc hóa đơn quảng cáo để ghi sổ | Marketing | không | không |
| 1A-2 | Soạn đề xuất ghi sổ, bảng liên kết chống ghi trùng, trạng thái đã ghi sổ | Kế toán | 1A-1 | có |
| 1A-3 | Giao diện "Hóa đơn quảng cáo chưa hạch toán" và dòng giải thích của Ly | Kế toán | 1A-2 | không |
| 1B-1 | Nhận diện báo giá đã ký và nút ghi nhận chấp nhận | CRM | không | có |
| 1B-2 | Gợi ý phiếu thu tiền cọc đúng tên khách | Kế toán | 1B-1 | không |
| 1B-3 | Truy vấn trạng thái thu tiền theo đơn hàng | Kế toán | không | không |
| 1B-4 | Nhãn thu tiền trong CRM và Hộp thư, Dy soạn tin nhắc | CRM | 1B-3 | không |

1A và 1B độc lập, có thể làm song song.

## 8. Rủi ro còn lại

- **Thuế nhà thầu nước ngoài:** nền tảng đã đăng ký thuế tại Việt Nam tự thu VAT; nền tảng chưa đăng ký cần thêm bước thuế nhà thầu riêng (đã có trong Kế toán), Đợt 1A chỉ ghi chi phí và Ly có thể nhắc bước này.
- **Trạng thái thu tiền là ước tính** khi khách có khoản trả trước hoặc chưa rõ ngày; nhãn ghi rõ điều đó.
- **Không ai cần làm gì thêm** cho bản thiết kế này: các PO tuyến sẽ tách issue theo bảng ở mục 7.
