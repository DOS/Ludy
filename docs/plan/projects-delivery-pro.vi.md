# Nâng cấp Quản lý Phần mềm Chuyên sâu cho Dự án (Đợt 12): Tóm tắt cho chủ sở hữu

> **Trạng thái: Đã chốt (Accepted)** - anh JOY đã phê duyệt phương án đề xuất (`Option A`) cho cả 4 quyết định `D-1` đến `D-4` vào `2026-12-05 02:28+07:00` ([bình luận #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7422033294), [bình luận #6483](https://github.com/DOS/Ludy/issues/6483#issuecomment-7422035646)). Ngày: 2026-12-05. Mốc mục tiêu: `M3 Paid pilot`, nhãn `line:projects`, `priority:P1`, issue gốc [#6483](https://github.com/DOS/Ludy/issues/6483) (`Bước 0` [#6484](https://github.com/DOS/Ludy/issues/6484), `Gói 1` [#6486](https://github.com/DOS/Ludy/issues/6486), `Gói 2` [#6487](https://github.com/DOS/Ludy/issues/6487), `Gói 3` [#6488](https://github.com/DOS/Ludy/issues/6488)).
>
> Bản kế hoạch chi tiết tiếng Anh: [projects-delivery-pro.md](projects-delivery-pro.md). Tài liệu chốt kiến trúc: [ADR-0065](../adr/0065-projects-software-delivery-pro.md) (`Accepted`). Tham chiếu liên quan: [projects.md](projects.md), [projects-v2.md](projects-v2.md), [projects-software-core.md](projects-software-core.md), [projects-github-integration.md](projects-github-integration.md).

Giải thích nhanh thuật ngữ kỹ thuật (lần đầu sử dụng):
- **Bộ lọc đã lưu theo từng dự án (`Project Saved View`, bảng `ludy_projects.project_saved_view`):** Lưu lại tổ hợp bộ lọc (mức ưu tiên, loại việc, nhãn, cột mốc, Sprint, người làm, sắp xếp) và kiểu xem (Bảng/Danh sách/Tiến độ/Phân tích) gắn riêng với một dự án cụ thể, tránh lộ nhãn hay cột mốc của dự án riêng tư `#2604` ra toàn công ty.
- **Thao tác hàng loạt nguyên tử (`Atomic Bulk Update`):** Khi chọn nhiều việc (tối đa 50 việc/lần) để đổi trạng thái, mức ưu tiên, nhãn hay Sprint, toàn bộ danh sách phải hợp lệ cùng lúc; chỉ cần 1 việc đang bị AI giữ khóa (`TASK_CHECKED_OUT`) hoặc không thuộc quyền xem thì cả thao tác hủy sạch, không sửa dở dang.
- **Phát sinh giữa Sprint (`Scope Creep`) & Thời gian hoàn tất (`Lead Time`):** Đo số lượng việc và điểm được thêm vào hoặc rút ra sau khi Sprint đã bắt đầu, cùng thời gian trung vị từ lúc tạo việc tới lúc hoàn thành.
- **Rào `le_scope` & Dự án riêng tư `#2604`:** Cơ chế lọc quyền đọc theo pháp nhân và danh sách thành viên dự án riêng tư đảm bảo các biểu đồ, chỉ số và file CSV không bao giờ rò rỉ dữ liệu ẩn.

---

## 1. Đợt 12 bổ sung những gì so với Linear và Jira Software?

Sau khi Đợt 11 (`#6290`) hoàn thiện lõi đầu việc (Priority, Loại việc, Nhãn, Cột mốc, Việc con, Mẫu đầu việc, Tệp đính kèm và Vy phân loại), Đợt 12 giải quyết tiếp **4 nhóm tính năng tăng tốc vận hành hằng tuần** cho các nhóm phần mềm và sản phẩm SME (1 đến 30 người):

1. **Bộ lọc đã lưu theo dự án & Thao tác hàng loạt (`Gói 1`, [#6486](https://github.com/DOS/Ludy/issues/6486)):**
   - Lưu tối đa **30 bộ lọc/người/dự án** (riêng tư hoặc chia sẻ cho thành viên trong dự án đó), nhớ đầy đủ kiểu xem, nhiều nhãn, cột mốc, Sprint, mức ưu tiên, loại việc và sắp xếp theo độ ưu tiên hoặc điểm ước lượng (`story_points`).
   - Thanh chọn nhiều việc (tích ô chọn, giữ `Shift` để chọn dải, bấm `Esc` để bỏ chọn, tối đa **50 việc/lần**) giúp chuyển cột/trạng thái, đặt mức ưu tiên, gán người phụ trách, thêm/bớt nhãn, gán cột mốc hoặc chuyển Sprint chỉ trong 1 lần bấm.
2. **Tab Phân tích tiến độ Sprint & Vy phân tích rủi ro (`Gói 2`, [#6487](https://github.com/DOS/Ludy/issues/6487)):**
   - Tổng hợp chỉ số ngay trên dữ liệu lịch sử Sprint đang có (không cần chạy tác vụ nền tạo snapshot mỗi ngày): **việc phát sinh giữa Sprint** (`scopeCreep`), **tỷ lệ hoàn thành cam kết qua tối đa 12 Sprint** (`predictability`), **thời gian hoàn tất trung vị / p75** (`leadTime`), phân bố theo ưu tiên/loại việc/cột mốc, đếm việc trễ hạn/bị chặn/PR đang treo, kèm xuất file CSV an toàn công thức bảng tính.
   - Bổ sung nút trợ lý **Vy (`projects.delivery_insights`)** có tính phí qua đồng hồ AI: tổng hợp rủi ro, điểm nghẽn và nháp tổng kết Sprint từ số liệu thật (không tự sửa dữ liệu, chỉ lưu thành Ghi chú dự án khi người dùng bấm xác nhận). Tắt AI vẫn dùng 100% biểu đồ, bảng số liệu và xuất CSV.
3. **Đồng bộ GitHub nâng cao trên nền ADR-0060 (`Gói 3`, [#6488](https://github.com/DOS/Ludy/issues/6488)):**
   - Nút **sao chép nhanh tên nhánh git** chuẩn hóa (`feat|fix|chore/<KEY>-<N>-<slug>`).
   - Nhận sự kiện GitHub **duyệt PR (`pull_request_review`)** và **kiểm tra tự động CI (`check_suite`)** để hiện huy hiệu trạng thái duyệt & CI ngay trên thẻ việc (giữ nguyên đánh dấu dữ liệu ngoài `tainted = true` và khóa cứng liên kết `https://github.com/`).
   - Tùy chọn **tự mở lại việc khi GitHub Issue được mở lại** (`inbound_reopen_on_issue_reopened`, mặc định **TẮT** để giữ nguyên hành vi cũ và có chống vòng lặp).
   - Nút **Tạo GitHub Issue từ việc Ludy** (hiện hộp thoại xác nhận trước khi gửi, khóa xác thực GitHub chỉ mở ở tiến trình nền `ludy_worker`, không mở trong máy chủ API).

---

## 2. Mặc định gọn nhẹ cho người dùng một mình (OPC) và bảo mật

- **Không cần cài đặt thêm (`zero-setup`):** Tạo dự án mới không cần tạo trước bộ lọc hay bật tính năng GitHub mới; ô tích chọn hàng loạt chỉ hiện khi rê chuột hoặc chọn việc; tùy chọn mở lại việc từ GitHub mặc định tắt.
- **Tách riêng `project_saved_view` khỏi `ludy_kernel.saved_view`:** Nhờ tách theo `(org_id, project_id)` với chính sách `project_visibility` (`#2604`) và `briefing_sealed_closed`, bộ lọc chia sẻ trong một dự án bí mật không bao giờ xuất hiện ở màn hình `/tasks` hay lộ tên nhãn/cột mốc sang người không thuộc dự án.
- **Chống sửa chéo khi thao tác hàng loạt:** Khóa dòng theo thứ tự cố định chống kẹt khóa (`deadlock`), kiểm tra rõ ràng khóa AI (`TASK_CHECKED_OUT`) và quyền `le_scope` trước khi ghi; sai 1 việc là hủy cả lô.
- **Trợ lý Vy an toàn (`ADR-0018`):** Tiêu đề việc và tiêu đề PR được bọc khung `<<< >>>`, kiểm tra khớp số liệu (`draftFiguresOutside`) và không đọc bảng ghi chú cá nhân.

---

## 3. Lộ trình 4 bước & 4 quyết định đã chốt với anh JOY (`D-1` đến `D-4`)

Theo phê duyệt của anh JOY vào `2026-12-05 02:28+07:00` ([bình luận #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7422033294), [bình luận #6483](https://github.com/DOS/Ludy/issues/6483#issuecomment-7422035646)), cả 4 quyết định đều chốt **Phương án A** và triển khai tuần tự dưới [#6483](https://github.com/DOS/Ludy/issues/6483):

1. **Bước 0 (`Step 0` Invariants, [#6484](https://github.com/DOS/Ludy/issues/6484)):** Đăng ký trước bảng `ludy_projects.project_saved_view` vào các bài kiểm thử bất biến (`rls-matrix.db.test.ts` và `member-vy-background.db.test.ts`).
2. **Gói 1 (`Slice 1`, [#6486](https://github.com/DOS/Ludy/issues/6486) - `shared-core`):** Tạo bảng `project_saved_view`, cập nhật `ludy_kernel.org_purge` + PDPL, mở rộng bộ lọc/sắp xếp, lệnh `projects.task.bulk_update` và giao diện Bộ lọc đã lưu + Chọn hàng loạt.
3. **Gói 2 (`Slice 2`, [#6487](https://github.com/DOS/Ludy/issues/6487)):** Tab Phân tích Sprint (phát sinh giữa Sprint, tỷ lệ hoàn thành, lead time, phân bố, xuất CSV an toàn) và trợ lý Vy `projects.delivery_insights`.
4. **Gói 3 (`Slice 3`, [#6488](https://github.com/DOS/Ludy/issues/6488)):** Sao chép nhánh git, huy hiệu review PR / CI, tùy chọn mở lại việc từ GitHub Issue và nút tạo GitHub Issue có xác nhận.
