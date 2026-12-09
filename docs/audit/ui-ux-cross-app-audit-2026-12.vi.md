# Báo cáo Kiểm toán Giao diện, Trải nghiệm & Hệ thống Thiết kế Toàn ứng dụng Ludy (12/2026)

- **Ngày lập:** 09/12/2026
- **Người đặt hàng:** Chủ sở hữu JOY
- **Phạm vi kiểm tra:** Toàn bộ **686 tệp giao diện** trên nhánh `dev` (kho thiết kế dùng chung, 133 màn hình và 519 khối giao diện) cùng **30.781 chuỗi chữ tiếng Việt** (`vi.ts`, dung lượng 2,5 MB) trên đủ **8 phân khu** của Ludy.
- **Bản thiết kế kỹ thuật chi tiết cho đội ngũ lập trình (tiếng Anh):** [ui-ux-cross-app-audit-2026-12.md](ui-ux-cross-app-audit-2026-12.md)

---

## 1. Kết luận cốt lõi: Cả 3 nhận định của JOY đều hoàn toàn chính xác

Kết quả đo đạc toàn bộ ứng dụng xác nhận đúng ba vấn đề lớn mà JOY đã nhìn thấy, đồng thời chỉ ra đúng nguyên nhân gốc rễ để xử lý một lần tận gốc thay vì chắp vá từng màn:

### 1.1 Tình trạng "tường chữ" nặng nề trên hầu hết mọi ứng dụng
- Toàn bộ giao diện tiếng Việt hiện có **30.781 chuỗi chữ** với tổng cộng **1.266.542 ký tự**.
- Trong đó có **3.875 chuỗi dài hơn 80 ký tự**, **976 chuỗi dài hơn 140 ký tự**, **342 chuỗi dài hơn 200 ký tự**, và **81 chuỗi dài hơn 300 ký tự** (kỷ lục lên tới **1.475 ký tự** trong một đoạn cấp quyền).
- Nguyên nhân không phải vì sản phẩm cần giải thích kỹ, mà vì **Ludy hiện chưa có nút giải thích bật lên khi bấm** (biểu tượng chữ `i` hoặc `?`, gọi là `InfoPopover` - hộp chú thích nổi). Do không có chỗ cất gọn, mọi giải thích luật thuế (TT133, TT99, TT152, Nghị định 68, Nghị định 123, Bộ luật Lao động), quy tắc bảo mật AI và hướng dẫn kỹ thuật đều bị đổ thẳng ra giữa màn hình dưới dạng hàng chục đoạn văn dài (riêng màn soạn bài đăng `social-post` có **82 đoạn chú thích**, màn xem đề xuất tài chính `proposal-detail` có **79 đoạn**, hóa đơn bán hàng có **37 đoạn**, hộ kinh doanh có **33 đoạn**, bảng lương có **32 đoạn**).
- **Lỗi nghiêm trọng cần dọn ngay:** Có **6 chuỗi chữ trên màn hình thật bị lọt mã theo dõi nội bộ của lập trình viên (`#2520`, `#2535`)**, và nhiều màn Nhân sự / Engage / Dự án bị lọt thuật ngữ kỹ thuật nội bộ như `decimal.js`, `SubjectVault`, `(Stage 8A)`, `Haversine`, `SQL`, `SHA-256`, `R2`, `Tầng 1 / Tầng 2`, hay vẫn còn dùng cụm từ sai quy chuẩn `"tác tử AI"` thay vì `"đồng nghiệp AI"`.

### 1.2 Mỗi ứng dụng trông như tự viết riêng vì thiếu "tầng khối giao diện lắp ghép"
- Điều bất ngờ khi đo thực tế: ở các nút bấm và ô nhập cơ bản nhất, 93% màn hình đã dùng thư viện chung `@ludy/ui` (chỉ còn 417 thẻ HTML tự viết rải rác, chủ yếu là **80 ô đánh dấu tự viết**, **52 bảng tự viết** và **225 nút tự viết**).
- **Lý do mỗi màn vẫn lệch nhau hoàn toàn** là vì kho dùng chung `@ludy/ui` hiện mới chỉ có 22 mảnh nhỏ rời rạc, **thiếu toàn bộ các khối lắp ghép dùng hằng ngày**: thanh tiêu đề trang nâng cao, thanh lọc dữ liệu, thẻ số liệu tổng quan (KPI), ô sao chép nhanh đường dẫn/mã, khung mở rộng đóng mở gọn, nút chú thích nổi (`Tooltip` và `InfoPopover`), và thanh menu cây bên trái.
- Vì thiếu các khối này, các nhóm tự vẽ đi vẽ lại hàng chục phiên bản khác nhau:
  - **146 màn hình tự vẽ trạng thái trống** không thống nhất kiểu dáng.
  - **50 màn hình tự vẽ thanh tìm kiếm và bộ lọc** theo nhiều kiểu khác nhau.
  - **37 màn hình tự vẽ thẻ số liệu KPI** với 4 kiểu bo góc, cỡ chữ và khoảng đệm khác nhau.
  - **33 màn hình tự vẽ hộp sao chép nhanh** (chỗ báo bằng chữ, chỗ báo bằng thông báo nổi, chỗ bấm xong không đổi trạng thái).
  - **262 tệp phải mượn tạm chú thích mặc định của trình duyệt (`title=`) tới 716 lần** vì chưa có khung chú thích `Tooltip` chuẩn (những chú thích này chậm, xấu và không dùng được trên điện thoại).
  - **67 tệp dùng 333 chữ siêu nhỏ (10px - 11px)**, tập trung ở Cộng tác (201 chỗ) và eSign (100 chỗ), phá vỡ chuẩn tối thiểu 12px giúp đọc rõ dấu tiếng Việt.
  - Khung thẻ `Card` trong kho dùng chung đang vẽ viền mờ (`ring`), trong khi nửa còn lại của ứng dụng tự vẽ viền mảnh (`border`), khiến các thẻ đứng cạnh nhau ngay trên cùng một trang Tổng quan trông lệch nét.

### 1.3 Điều hướng và bố cục bị tách đôi thành hai thế giới khác nhau
- **Điểm sáng đã có sẵn trong Ludy (chuẩn mẫu để nhân rộng):** Khu vực **Dự án (Ludy Cộng tác)** mà JOY khen ngợi có trải nghiệm rất gần chuẩn phần mềm hiện đại như Linear và Attio:
  1. **Thanh menu cây thu gọn bên trái:** mục con nằm gọn ngay dưới mục cha, có đường kẻ dẫn hướng mảnh, mũi tên đóng mở gọn và số đếm ngay bên phải.
  2. **Thanh đầu trang 1 dòng dính trên cùng:** gộp tên dự án, các thẻ chuyển góc nhìn, bộ lọc gọn trong 1 nút, menu `...` giấu hơn 10 thao tác phụ và đúng 1 nút hành động chính, tiết kiệm khoảng 70px chiều cao màn hình.
- **Phần còn lại của hệ thống đang bị chắp vá hoặc dồn đống:**
  - **Việc của tôi (`my-work`)** và **Ghi chú (`notes`)** đang hiện **hai thanh menu danh sách trùng hệt nhau đứng cạnh nhau** (một thanh ở khung ngoài và một thanh nữa tự vẽ bên trong trang).
  - **Nhân sự (HR)** vì thiếu mục con ở thanh menu trái nên nhồi **19 khối chức năng xếp chồng dọc** trên trang `Nhân viên` và **24 thẻ xếp chồng dọc** trên trang `Của tôi` (làm màn điện thoại kéo dài vô tận).
  - **Tài chính** giữ menu trái phẳng, giấu hơn 10 màn hình quan trọng (Sổ cái, Tài sản cố định, Khách hàng, Nhắc thu nợ, Sàn thương mại điện tử) vào các thẻ phụ ẩn; đồng thời trang `Tổng quan tài chính` chồng **15 khối dọc**, trang `Kho hàng` chồng **14 khối**, trang `Thuế GTGT` chồng **14 khối**.
  - **Ludy Engage** ép 4 mảng khác hẳn nhau (Hộp thư, Quản lý khách hàng CRM, Marketing, Báo cáo) vào chung 1 danh sách phẳng, lại xung đột 3 tầng giữa cây menu trái, thẻ ngang và nút `"Công cụ"`; riêng màn `Email` tự đóng khung hẹp khác hẳn các trang xung quanh.
  - **Ludy AI** mở hẳn cột menu trái rộng 208px chỉ để đặt **đúng 1 dòng duy nhất** (`Đội ngũ AI`).
  - **Cài đặt** luôn ghi chung một tiêu đề lớn `"Cài đặt"` cho cả 8 trang con, không phân nhóm Cá nhân với Tổ chức, và bấm sang `Nhật ký hoạt động` thì mất luôn cột menu Cài đặt.

---

## 2. Bảng điểm đánh giá chi tiết 8 phân khu (thang điểm 1 đến 5)

*Thang điểm: 1 = rất rời rạc / nhiều chữ rối mắt; 3 = dùng được nhưng chưa đồng đều; 5 = sắc nét, gọn gàng ngang chuẩn Linear / Stripe / Attio.*

| Phân khu | Đồng bộ thành phần | Cô đọng nội dung chữ | Bố cục & độ sắc nét | Thanh menu & điều hướng | Điểm trung bình | Nhận xét ngắn gọn nhất |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **0. Kho thiết kế & Khung chung** | 2,5 | 3,0 | 3,0 | 2,0 | **2,6 / 5** | Nền màu và hỗ trợ người dùng tốt, nhưng thiếu các khối ghép chung; tệp menu `app-nav` dài 1.424 dòng chép dán 6 lần, mũi tên đóng mở xoay ngược chiều nhau. |
| **1. Tổng quan & Việc của tôi** | 2,0 | 2,0 | 2,5 | 2,0 | **2,1 / 5** | Tổng quan lặp nút Tạo mới và danh sách ứng dụng đã có trên thanh trên/trái; Việc của tôi hiện **trùng 2 thanh menu danh sách** và tự vẽ 3 thanh chuyển chế độ. |
| **2. Cộng tác (Dự án, Việc, Ghi chú, Họp)** | 2,5 | 2,0 | 3,0 | **4,0** | **2,9 / 5** | **Màn Dự án đạt chuẩn mẫu (4,5/5)**, nhưng các màn anh em lệch nhịp: chi tiết Cuộc họp chồng **25 đến 33 thẻ**, Họp có **219 câu quá dài**, toàn khu vực có **201 chữ siêu nhỏ 10-11px**. |
| **3. Tài chính (Kế toán)** | 2,0 | **1,5** | 2,0 | 2,5 | **2,0 / 5** | **Nặng tường chữ nhất toàn ứng dụng** (72 phụ đề trung bình 165 ký tự, lọt mã `#2520`); Tổng quan chồng 15 khối, Kho và VAT chồng 14 khối; 15 bảng tự vẽ. |
| **4. Ludy Engage (Hộp thư, CRM, Marketing)** | 2,2 | 1,8 | 2,6 | 2,0 | **2,2 / 5** | Bề mặt lớn nhất (172 tệp) như 5 ứng dụng nhỏ ghép lại: CRM (`Liên hệ`, `Cơ hội`) khá đẹp (3,8/5), nhưng `Soạn bài` (82 đoạn chú thích), `Chiến dịch quảng cáo` (phụ đề 302 ký tự) và `Email` kéo tụt trải nghiệm. |
| **5. Nhân sự (HR)** | 2,0 | **1,7** | 2,1 | 2,2 | **2,0 / 5** | **48 ô đánh dấu tự viết**, 15 bảng tự viết; dồn 19 khối vào `Nhân viên` và 24 thẻ vào `Của tôi`; lọt tên kỹ thuật (`decimal.js`, `SubjectVault`, `Stage 8A`, `#2535`, `Haversine`). |
| **6. Ludy eSign (Ký kết)** | 2,5 | 2,5 | 2,5 | 2,5 | **2,5 / 5** | **100 chữ siêu nhỏ 10-11px**, 29 biểu tượng tự vẽ tay, 8 đến 10 mục mở sẵn chồng lên nhau ở chi tiết hồ sơ ký, lề màn hình bị cộng dồn hai lần ở trang Mẫu và Gửi hàng loạt. |
| **7. Ludy AI & Cài đặt** | 2,5 | 2,0 | 2,5 | 2,0 | **2,3 / 5** | Menu Ludy AI mở cột rộng cho 1 mục; Cài đặt ghi 1 tiêu đề chung cho 8 trang; màn ghép nối AI hiển thị đoạn giải thích dài hơn **1.100 ký tự**; thông báo lặp đoạn 490 ký tự bên cạnh 1 nút gạt. |
| **Trung bình toàn bộ Ludy** | **2,28** | **2,06** | **2,53** | **2,40** | **2,32 / 5** | **Tính năng bên trong rất sâu và chắc chắn, nhưng lớp vỏ hiển thị cần một đợt đồng bộ tổng thể để đạt đẳng cấp sản phẩm thương mại hiện đại.** |

---

## 3. Minh họa cụ thể: Trước và Sau khi chuẩn hóa

### 3.1 Cắt gọn chữ (giảm 50% đến 85% chữ thừa, vẫn giữ nguyên độ chính xác pháp lý Việt Nam)

Nguyên tắc mới: **Mỗi màn hình chỉ giữ 1 dòng ngắn gọn dễ quét mắt; toàn bộ quy định luật, điều khoản và ngoại lệ được cất gọn vào nút `i` (chú thích nổi) mở ra khi cần.**

| Màn hình | Trước đây (đang hiển thị trên app) | Sau khi chuẩn hóa (gọn, sạch, dễ hiểu) | Giảm chữ |
| :--- | :--- | :--- | :---: |
| **Chiến dịch quảng cáo** (Engage) | *"Soạn một chiến dịch, nhờ Uy, đồng nghiệp AI về marketing, viết bản đầu, rồi gửi chủ sở hữu hoặc quản trị duyệt. Trước khi được duyệt, chưa gửi gì lên nền tảng quảng cáo. Duyệt xong, Ludy giữ số tiền trong hạn mức, tạo chiến dịch ở trạng thái tạm dừng trên nền tảng, rồi tự bật từ ngày bắt đầu."* (302 ký tự ngay dưới tiêu đề) | *"Soạn chiến dịch, duyệt hạn mức rồi tự bật đúng ngày chạy."* + nút `i` xem cơ chế duyệt | **-81%** |
| **Kiểm tra hóa đơn khấu trừ VAT** (Tài chính) | *"Hóa đơn mua vào từ 5 triệu đồng trở lên (tính cả thuế GTGT; 20 triệu đồng với hóa đơn trước ngày 01/07/2025), kể cả trường hợp nhiều hóa đơn của cùng một người bán trong cùng một ngày có tổng từ mức này trở lên, chỉ được khấu trừ thuế GTGT khi có chứng từ thanh toán không dùng tiền mặt..."* (475 ký tự) | *"Hóa đơn cần xác nhận thanh toán không tiền mặt để khấu trừ [25]."* + nút `i` xem quy định 5 triệu / 20 triệu | **-86%** |
| **Sàn thương mại điện tử** (Tài chính) | *"Chờ kế toán xác nhận bảng tài khoản sàn (#2520)"* *(lọt mã kỹ thuật)* | *"Đang chờ kế toán xác nhận tài khoản hạch toán sàn."* | Xóa lỗi lọt mã |
| **Mô phỏng tăng lương** (Nhân sự) | *"Mô phỏng tăng lương theo tỷ lệ % hoặc số tiền VND chính xác bằng decimal.js (BHXH doanh nghiệp, thuế TNCN, thực lĩnh, tổng chi phí năm). Mọi điều chỉnh chỉ ghi nhận sau khi người quản lý bấm áp dụng từng nhân sự."* (212 ký tự, *lọt tên thư viện `decimal.js`*) | *"Ước tính chi phí BHXH, thuế và thực lĩnh khi tăng lương trước khi áp dụng."* | **-65%** |
| **Duyệt đơn tăng ca** (Nhân sự) | *"Duyệt cấp 1 hoặc duyệt chính thức đơn OT. Đơn đã duyệt tự đồng bộ vào bảng lương nháp (hệ số Điều 98 BLLĐ 2019 hiện đánh dấu Chờ kế toán xác nhận #2535)."* (153 ký tự, *lọt `#2535`*) | *"Duyệt đơn tăng ca; đơn đã duyệt tự chuyển vào bảng lương."* | **-63%** |
| **Lịch hạn thuế trên Tổng quan** | *"Hạn theo Luật Quản lý thuế 108/2025/QH15 và Nghị định 252/2026/NĐ-CP (trước 2026-07-01: Luật 38/2019/QH14); bảng hạn chưa được kế toán xác nhận. Hạn rơi vào thứ Bảy, Chủ nhật..."* (268 ký tự) | Nhãn gọn: *"Bảng hạn tham khảo (chưa xác nhận)"* + nút `i` *"Xem căn cứ pháp lý"* | **-87%** |
| **Kết nối Microsoft Teams** (Cuộc họp) | Một đoạn hướng dẫn quản trị IT dài **515 ký tự** (4 câu liền nhau) nằm ngay trong khung kết nối. | *"Chỉ liệt kê bản ghi và chép lời từ Microsoft 365; chỉ tải về khi bạn bấm Nhập."* + nút xem hướng dẫn | **-85%** |
| **Tự động hóa Dự án** (Cộng tác) | *"Quy tắc Tầng 1 chạy hoàn toàn định kỳ không tốn AI và nhường khóa tác vụ của tác nhân. Đề xuất Tầng 2 của @Vy luôn chờ người duyệt."* (131 ký tự, *đầy thuật ngữ nội bộ*) | *"Quy tắc tự động chạy theo lịch; đề xuất từ Vy luôn chờ bạn duyệt."* | **-50%** |
| **Cài đặt tra cứu mã số thuế** (Cài đặt) | Hai đoạn văn xếp chồng dài **337 ký tự** cạnh 1 nút gạt bật/tắt. | *"Tự gợi ý tên và địa chỉ từ mã số thuế (gửi MST tới dịch vụ tra cứu ngoài)."* + nút `i` *"Chi tiết bảo mật"* | **-78%** |

### 3.2 Đồng bộ giao diện và bố cục (Trước -> Sau)

| Hạng mục | Thực trạng hiện tại | Sau khi đồng bộ theo chuẩn mới |
| :--- | :--- | :--- |
| **Thanh menu bên trái (cả 6 ứng dụng)** | Chỉ Cộng tác và một phần Engage có cây mục con; Tài chính, Nhân sự, eSign, Cài đặt để danh sách phẳng; Ludy AI mở cột rộng cho 1 mục; Việc của tôi và Ghi chú bị hiện 2 thanh menu trùng nhau. | **Một bộ menu cây duy nhất (`AppSidebarTree`) theo chuẩn Dự án:** mọi ứng dụng có nhóm con gọn ngay dưới mục cha, 1 chiều mũi tên thống nhất, xóa thanh menu trùng ở Việc của tôi & Ghi chú, chia Cài đặt thành *Cá nhân* và *Tổ chức*, đưa Ludy AI thành 3 mục rõ ràng (*Đồng nghiệp AI*, *Ngân sách*, *Kết nối AI*). |
| **Các trang đang bị "dồn đống dọc"** | `Nhân viên` chồng 19 khối, `HR Của tôi` chồng 24 thẻ, `Tổng quan tài chính` chồng 15 khối, `Kho` & `VAT` chồng 14 khối, `Chi tiết cuộc họp` chồng 25 đến 33 thẻ, `Chi tiết hồ sơ ký` mở sẵn 8 đến 10 khung. | Áp dụng **thanh đầu trang 1 dòng (`EntityHeaderBar`)** chuẩn Dự án để chia thành **3 đến 4 thẻ chức năng rõ ràng** trên mỗi trang: vào màn nào nhìn thấy đúng việc cần làm, không phải cuộn 10 màn hình mới thấy nút bấm. |
| **Bộ lọc, Bảng dữ liệu, Thẻ số liệu, Hộp sao chép** | Mỗi ứng dụng tự viết kiểu riêng (52 bảng tự viết, 50 thanh lọc, 37 thẻ KPI, 33 hộp sao chép, 80 ô đánh dấu tự viết, 716 chú thích `title=` mặc định). | Đóng gói thành **10 khối dùng chung chính thức** trong kho `@ludy/ui` và thay đồng loạt; gắn công cụ kiểm tra tự động trong hệ thống CI để **chặn tuyệt đối** các PR về sau tự viết lại thẻ HTML thô, chữ nhỏ dưới 12px hoặc câu chữ vượt ngưỡng. |

---

## 4. Đề xuất lộ trình triển khai để JOY duyệt

Toàn bộ công việc được chia thành **3 đợt rõ ràng** (không làm gián đoạn tính năng đang chạy; các nhánh ứng dụng có thể làm song song sau khi xong nền chung):

- **Đợt P0 - Dọn lỗi ngay & Xây nền dùng chung (tuần 1 đến tuần 2):**
  1. Dọn ngay lập tức 6 mã nội bộ (`#2520`, `#2535`), toàn bộ thuật ngữ kỹ thuật lọt ra giao diện (`decimal.js`, `SubjectVault`, `Stage 8A`, `Haversine`, `SQL`, `R2`, `"tác tử AI"`), và 5 lỗi trải nghiệm/trợ năng khẩn cấp (lỗi chạm trên điện thoại, lỗi đánh dấu sáng 2 dòng menu cùng lúc).
  2. Xây dựng và hoàn thiện **bộ khối giao diện dùng chung** trong `@ludy/ui` (`Tooltip`, `InfoPopover`, `PageHeader` / `EntityHeaderBar`, `FilterBar`, `DataTable`, `StatCard`, `CopyField`, `AppSidebarTree`, `DisclosureCard`, `EmptyState`, chuẩn hóa khung `Card` và bộ biểu tượng).
  3. Bật **2 hàng rào kiểm tra tự động trên CI** (kiểm tra thành phần giao diện và kiểm tra độ dài/từ cấm tiếng Việt) để mọi tính năng mới về sau tự động tuân chuẩn, không bị trôi lại.
  4. Triển khai bộ menu cây `AppSidebarTree` thống nhất trên khung chung, gỡ thanh menu trùng ở Việc của tôi & Ghi chú, chỉnh lại menu Ludy AI và Cài đặt.

- **Đợt P1 - Nâng cấp đồng loạt từng ứng dụng (tuần 3 đến tuần 5, các nhánh PO chạy song song):**
  - **Tài chính:** bật menu cây, tách gọn Tổng quan (15 khối -> 2 thẻ), Kho (14 -> 4 thẻ), VAT (14 -> 3 thẻ), thay 15 bảng tự viết và cắt giảm >55% tường chữ kế toán vào nút `i`.
  - **Nhân sự:** tách `Nhân viên` (19 khối -> 4 thẻ) và `Của tôi` (24 thẻ -> 4 thẻ), gom các hàng đợi duyệt về một mối, thay 48 ô đánh dấu & 15 bảng tự viết, cắt >50% tường chữ.
  - **Ludy Engage:** phân nhóm menu rõ ràng (*Hộp thư*, *CRM*, *Marketing*, *Báo cáo*), bỏ xung đột 3 tầng điều hướng, chuẩn hóa `Email`, rút gọn tường chữ ở `Chiến dịch quảng cáo`, `Soạn bài` và `Kết nối lịch`.
  - **Cộng tác & Cuộc họp:** chuẩn hóa màn `Dự án` sang `EntityHeaderBar`, tách `Chi tiết cuộc họp` (25 đến 33 thẻ -> 4 thẻ), gọn hóa `Ghi chú` và `Việc của tôi`, xóa 201 chữ siêu nhỏ 10-11px và cắt gọn 219 chuỗi dài của Cuộc họp.
  - **eSign:** đưa Thư mục và Gửi hàng loạt vào menu cây, tách `Chi tiết hồ sơ ký` thành 4 thẻ, sửa lỗi cộng dồn lề trang và xóa 100 chữ siêu nhỏ.
  - **Tổng quan, Ludy AI & Cài đặt:** bỏ các nút lặp trên Tổng quan, tách gọn màn `Đội ngũ AI`, cắt gọn mô tả thông báo và cấp quyền ứng dụng AI.

- **Đợt P2 - Đánh bóng toàn diện & Khóa chặt chuẩn chất lượng (tuần 6 đến tuần 7):**
  - Thay nốt 716 chú thích trình duyệt mặc định sang `Tooltip` đẹp, chuẩn hóa 146 trạng thái trống và khoảng đệm thẻ, rồi siết chặt hàng rào CI về mức 0 ngoại lệ cho mọi tệp mới.

### Các phương án để JOY chọn duyệt

1. **Phương án A (Khuyến nghị): Làm trọn gói theo lộ trình P0 -> P1 -> P2.**
   - *Hiệu quả:* Tạo bước nhảy vọt rõ rệt về độ gọn, độ sang và sự đồng nhất trên toàn bộ 6 ứng dụng của Ludy chỉ trong khoảng 5 đến 7 tuần; có hàng rào tự động giữ chuẩn lâu dài.
   - *Rủi ro:* Thấp (làm từng PR nhỏ gộp vào `dev`, kiểm thử tự động trước khi đẩy lên bản chính).
2. **Phương án B (Gọn nhẹ ưu tiên tốc độ): Chỉ làm P0 + cắt chữ & gọn bố cục cho 3 khu vực nặng nhất (Tài chính, Nhân sự, Engage).**
   - *Hiệu quả:* Giải quyết nhanh 75% cảm giác rối mắt và tường chữ trong 3 đến 4 tuần.
   - *Hạn chế:* eSign, Cuộc họp và phần còn lại vẫn giữ cảm giác hơi lệch cho tới khi làm đợt sau.
3. **Phương án C (Chỉ làm P0 dọn lỗi & bộ khung chung):**
   - *Hiệu quả:* Rất nhanh (1 đến 2 tuần), xóa sạch lỗi lọt mã nội bộ và khóa chuẩn cho tính năng mới.
   - *Hạn chế:* Các màn hình cũ hiện tại vẫn còn nhiều chữ và chưa đồng bộ ngay cho người dùng.
