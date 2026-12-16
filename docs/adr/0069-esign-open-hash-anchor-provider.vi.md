# 0069. Giao diện nhà cung cấp neo mã băm mở (mã nguồn mở) và bộ kết nối DOS Chain trên Ludy Cloud

- Trạng thái: **Đã chấp thuận** (soạn ngày `2026-12-15` cho Issue [#9036](https://github.com/DOS/Ludy/issues/9036); chủ sở hữu duyệt ngày `2026-12-16` cho Issue [#9179](https://github.com/DOS/Ludy/issues/9179)).
- Ngày: 2026-12-15
- Người quyết định: Chủ sở hữu (JOY).
- Tham chiếu: [ADR-0069 (tiếng Anh)](0069-esign-open-hash-anchor-provider.md), [Kế hoạch eSign](../plan/esign.md), [Báo cáo pháp lý eSign Việt Nam](../research/esign-vietnam-legal-2026.md), [ADR-0007](0007-tenancy-and-context.md), [ADR-0013](0013-evidence-storage-and-integrity.md), [ADR-0027](0027-oss-core-and-crove-cloud.md), [ADR-0030](0030-composition-root.md), [scope.md](../product/scope.md).

## Bối cảnh và vấn đề cần giải quyết

Hiện nay, Ludy eSign niêm phong mọi hồ sơ đã ký xong thành một tệp PDF hoàn chỉnh kèm mã vân tay mật mã SHA-256 (mã băm một chiều duy nhất đại diện cho nội dung tệp, chỉ cần sửa 1 ký tự là mã này thay đổi hoàn toàn), xuất Chứng thư kiểm toán (Audit Certificate) và cung cấp trang xác minh công khai `/sign/verify` (Thẻ chứng nhận xác minh của Slice 91).

Trong thực tế tranh chấp hợp đồng hoặc kiểm toán dài hạn, các bên đôi khi muốn có thêm một **bằng chứng tồn tại độc lập từ bên thứ ba** để chứng minh rằng tệp PDF đã niêm phong thực sự tồn tại từ thời điểm đó và không bị ai (kể cả quản trị viên hệ thống) chỉnh sửa hay lùi ngày về sau. Kỹ thuật **neo mã băm** (Hash Anchoring: gửi mã băm SHA-256 lên một sổ cái độc lập không thể sửa đổi như blockchain hoặc máy chủ đóng dấu thời gian) giải quyết tốt nhu cầu này, và tầng **Ludy Cloud** có thể kết nối trực tiếp **DOS Chain** để cung cấp tính năng này tự động cho khách hàng Cloud.

Tuy nhiên, thiết kế này cần tuân thủ 4 ranh giới bắt buộc:
1. Bản mã nguồn mở Ludy (`AGPL-3.0`) phải chạy độc lập 100% bằng `docker compose up`, tuyệt đối không phụ thuộc dịch vụ DOS.
2. Trải nghiệm người dùng phải hoàn toàn quen thuộc như web thông thường (Web2), không ví tiền số, không phí giao dịch (gas), không làm chậm quá trình ký.
3. Không bao giờ hiểu nhầm hay quảng bá neo mã băm blockchain là thay thế cho chữ ký số công cộng (CA) hay dấu thời gian chuẩn (TSA) theo luật Việt Nam.
4. Không bao giờ đưa nội dung hợp đồng hay thông tin cá nhân (PII) lên blockchain.

## Tóm tắt 5 trụ cột quyết định kiến trúc

### 1. Ranh giới nghiêm ngặt giữa mã nguồn mở (OSS) và Ludy Cloud
- **Lõi mã nguồn mở (`DOS/Ludy`, `AGPL-3.0`):** Định nghĩa giao diện cổng mở `HashAnchorProvider` gồm 4 phần chuẩn (`id`, `kind`, `anchorBatch(merkleRoot)`, `verifyAnchor(digest, proof)`). Mặc định tắt hoàn toàn (`SIGN_HASH_ANCHOR_PROVIDER=none`), không cần cấu hình hay kết nối bên ngoài nào khi chạy `docker compose up`. Doanh nghiệp tự host có thể tự cắm các chuẩn mở như OpenTimestamps, máy chủ đóng dấu thời gian RFC 3161 (TSA), hoặc một điểm kết nối RPC (giao diện gọi mạng blockchain) chuẩn EVM tuỳ chọn mà không hề dính tới DOS.
- **Tầng Ludy Cloud (mã nguồn riêng):** Cung cấp **bộ kết nối DOS Chain (DOS Chain Anchor Adapter)** thông qua điểm lắp ghép hệ thống ([ADR-0030](0030-composition-root.md)), bật sẵn cho khách hàng Ludy Cloud. Bộ kết nối gom nhiều mã băm SHA-256 lại thành một **gốc cây Merkle** (Merkle root: một mã băm tổng hợp đại diện cho hàng chục hoặc hàng trăm tài liệu cùng lúc) theo chu kỳ, giúp chi phí giao dịch trên DOS Chain gần như bằng 0.

### 2. Trải nghiệm Web2 hoàn toàn vô hình (không ví, không phiền hà)
- Người gửi và người ký **không bao giờ** phải cài ví tiền số, ký giao dịch blockchain hay trả phí gas.
- Việc neo mã băm chạy ngầm **bất đồng bộ sau khi tệp PDF đã niêm phong xong**. Quá trình ký, niêm phong PDF, gửi email thông báo và tải Chứng thư kiểm toán không bao giờ bị treo hay lỗi kể cả khi mạng neo mã băm đang tạm gián đoạn (worker chạy nền có cơ chế thử lại giới hạn và chống lặp).
- Khi đã có biên nhận neo mã băm, **Chứng thư kiểm toán PDF** và trang **`/sign/verify` (Thẻ chứng nhận xác minh Slice 91)** sẽ tự động hiển thị thêm một khối gọn gàng mang tên **"Neo mã băm độc lập" (Independent Hash Anchor)** gồm: tên nhà cung cấp, mã giao dịch/số khối, trạng thái khớp bằng chứng Merkle, và mã QR hoặc liên kết mở trang tra cứu công khai. Khi tính năng tắt hoặc chưa có biên nhận, khối này tự ẩn hoàn toàn.

### 3. Định vị pháp lý rõ ràng tại Việt Nam (bổ trợ, tuyệt đối không thay thế)
- Neo mã băm trên blockchain cung cấp bằng chứng toán học về **tính toàn vẹn nội dung** và **thời điểm tồn tại** của tài liệu.
- Tuy nhiên, ADR khẳng định rõ tính năng này chỉ mang tính **bổ trợ**, tuyệt đối **không thay thế** chữ ký số công cộng từ các tổ chức chứng thực (CA) được cấp phép tại Việt Nam (`VNPT SmartCA`, `Viettel MySign`, `MISA eSign` / `MISA WeSign`) cũng như dấu thời gian chuẩn TSA theo Luật Giao dịch điện tử `20/2023/QH15`, Nghị định `23/2025/ND-CP` và Nghị định `337/2025/ND-CP` (hợp đồng lao động điện tử).

### 4. Bảo vệ quyền riêng tư, cô lập dữ liệu tổ chức và an toàn mạng
- **Chỉ mã băm một chiều rời khỏi tổ chức:** Tuyệt đối không đưa nội dung hợp đồng, tiêu đề, tên người ký, email, số tiền hay bất kỳ dữ liệu cá nhân (PII) nào lên blockchain hay sổ cái công khai.
- **Bảo vệ hồ sơ mật theo mặc định:** Các hồ sơ nhạy cảm như hợp đồng lao động (`hr_contract`) và biên bản cuộc họp (`meeting_minutes`) mặc định **không tham gia neo mã băm** (chỉ bật nếu tổ chức chủ động cho phép theo chính sách riêng, và vẫn chỉ gửi mã băm ẩn danh, không rò rỉ siêu dữ liệu).
- **Bảng lưu biên nhận an toàn (`ludy_sign.envelope_anchor_receipt`, dự kiến ở Giai đoạn 1):** Chỉ lưu dữ liệu kỹ thuật không chứa PII (`org_id`, `envelope_id`, `sealed_sha256`, `provider_id`, `tx_id`, `block_ref`, `merkle_root`, `merkle_proof_json`, `anchored_at`, `explorer_url_template`), bật cô lập dữ liệu từng doanh nghiệp bằng RLS (Row-Level Security qua `ludy_kernel.apply_tenant_rls`), và chỉ ghi qua một đường ghi chuẩn `Runtime.execute()`.
- **Chống tấn công rò rỉ mạng nội bộ (SSRF):** Tách thành 2 bước worker riêng biệt (`QUEUE_EGRESS` không cho ra mạng ở bước gom dữ liệu, và chỉ cho phép kết nối HTTPS công khai đã kiểm duyệt ở bước gửi mã băm).

### 5. Lộ trình triển khai theo 2 giai đoạn
- **Giai đoạn 1 (Mã nguồn mở OSS trên `DOS/Ludy`):** Xây dựng giao diện `HashAnchorProvider`, bộ kết nối mặc định `none` cùng bộ kết nối chuẩn mở, tạo bảng biên nhận `ludy_sign.envelope_anchor_receipt`, triển khai worker chạy ngầm sau khi niêm phong, và bổ sung khối hiển thị tuỳ chọn trên Chứng thư kiểm toán PDF và trang `/sign/verify`.
- **Giai đoạn 2 (Tầng riêng Ludy Cloud):** Triển khai bộ kết nối **DOS Chain Anchor Adapter** trong kho mã riêng Ludy Cloud, bật worker gom cây Merkle theo chu kỳ cho khách hàng Cloud và gắn liên kết tra cứu công khai trên DOS Chain Explorer.

## Hệ quả và đánh đổi

- **Lợi ích:** Bản mã nguồn mở giữ nguyên tính độc lập 100%; khách hàng Ludy Cloud có thêm lớp bảo chứng chống giả mạo trên DOS Chain hoàn toàn miễn phí thao tác ví và chi phí gần như bằng 0; đảm bảo tuân thủ quyền riêng tư và ranh giới pháp lý Việt Nam.
- **Đánh đổi:** Vì neo mã băm chạy ngầm và gom theo đợt để tối ưu chi phí, bản Chứng thư kiểm toán tải về ngay giây đầu tiên sau khi ký có thể chưa có mã giao dịch neo; ngay khi đợt Merkle hoàn tất, trang `/sign/verify` và các lần tải Chứng thư sau đó sẽ hiển thị đầy đủ biên nhận.
