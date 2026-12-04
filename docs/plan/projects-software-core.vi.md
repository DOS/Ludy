# Lõi quản lý đầu việc phần mềm & Phân cấp cho Dự án (Đợt 11): Tóm tắt cho chủ sở hữu

> **Trạng thái: Đã chốt (Accepted)** - anh JOY đã phê duyệt phương án đề xuất (`Option A`) cho cả 4 quyết định `D-1` đến `D-4` vào `2026-12-04` ([bình luận #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7397351483), [bình luận #6290](https://github.com/DOS/Ludy/issues/6290#issuecomment-7397351583)). Ngày: 2026-12-03 (chốt 2026-12-04). Mốc mục tiêu: `M3 Paid pilot`, nhãn `line:projects`, `priority:P1`, issue gốc [#6290](https://github.com/DOS/Ludy/issues/6290) (`Bước 0` [#6338](https://github.com/DOS/Ludy/issues/6338), `Gói 1` [#6339](https://github.com/DOS/Ludy/issues/6339), `Gói 2` [#6340](https://github.com/DOS/Ludy/issues/6340), `Gói 3` [#6341](https://github.com/DOS/Ludy/issues/6341)).
>
> Bản kế hoạch chi tiết tiếng Anh: [projects-software-core.md](projects-software-core.md). Tài liệu chốt kiến trúc: [ADR-0064](../adr/0064-projects-software-issue-core-hierarchy.md) (`Accepted`). Tham chiếu liên quan: [projects.md](projects.md), [projects-v2.md](projects-v2.md), [projects-github-integration.md](projects-github-integration.md), [projects-workload.md](projects-workload.md), [projects-client-portal.md](projects-client-portal.md).

Giải thích nhanh thuật ngữ kỹ thuật (lần đầu sử dụng):
- **Đầu việc con 1 cấp (`Sub-issue`, cột `parent_project_task_id`):** Công việc nhỏ nằm dưới một công việc cha trong cùng dự án (ví dụ: 1 tính năng lớn chia làm 4 đầu việc con có người làm, hạn chót và trạng thái riêng), khác với danh sách kiểm tra (`checklist`) chỉ là dòng chữ tích chọn.
- **Chuỗi ủy quyền tác tử AI (`ludy_kernel.task.parent_task_id`):** Trường nội bộ ở tầng lõi để hệ thống kiểm tra nguồn gốc công việc do người hay AI giao (`humanRoot`) và ngăn tác tử AI tự duyệt việc của cấp dưới/chính mình. Đầu việc con của người dùng **tuyệt đối không** dùng chung trường này.
- **Cột mốc / Nhóm lớn (`Milestone / Epic`, bảng `project_milestone`):** Nhóm gom các đầu việc hướng tới một đợt phát hành hoặc mục tiêu lớn (như `"Ra mắt v1.0"`), có thể kéo dài qua nhiều chu kỳ sprint.
- **Bảng nội bộ máy móc (`MACHINERY`) & khóa lưu trữ tách biệt (`BlobStore`):** Bảng chỉ hệ thống nền dùng để dọn tệp đính kèm khi xóa việc/dự án/tổ chức, không cấp quyền đọc cho người dùng; tệp đính kèm lưu ở ngăn riêng `projects/<org_id>/<attachment_id>`, tách hẳn khỏi kho tệp chung `ludy_kernel.file`.
- **`le_scope`, Dự án riêng tư `#2604` & `shared-core`:** Hàng rào phân quyền theo pháp nhân (`le_scope`) và dự án riêng tư (`#2604`) đảm bảo người không có quyền không thấy tên nhãn, cột mốc, tệp đính kèm hay cả số lượng đầu việc con bị ẩn; `shared-core` là phần lõi dùng chung toàn hệ thống cần PO Nền tảng duyệt chéo khi chạm vào.

---

## 1. Đợt 11 bổ sung những gì cho doanh nghiệp nhỏ (OPC / SME)?

Ludy Dự án đã có bảng Kanban, Chu kỳ Sprint (`#4361`), Cột tùy chỉnh (`#2605`), Phụ thuộc (`#2601`), Dự án riêng tư (`#2604`), Tiến độ Gantt (`#2599`), Bấm giờ (`#2600`), Đồng bộ GitHub (`#5771`), Khối lượng nhóm (`#2602`) và Cổng khách hàng (`#2603`). Để các đội phần mềm và sản phẩm vừa và nhỏ (1 đến 30 người) dùng Ludy gọn như Linear hoặc Jira Software mà không phải thiết lập rườm rà, Đợt 11 bổ sung **7 mảnh ghép cốt lõi + trợ lý Vy**:

1. **Mức ưu tiên (`Priority`):** 5 mức rõ ràng (`Không đặt / none`, `Thấp / low`, `Trung bình / medium`, `Cao / high`, `Khẩn cấp / urgent`).
2. **Loại đầu việc (`Issue Type`):** Phân loại ngay từ lúc tạo hoặc lọc (`Việc thường / task`, `Lỗi / bug`, `Tính năng / feature`, `Cải tiến / improvement`).
3. **Nhãn phân loại theo từng dự án (`Labels`):** Tối đa **50 nhãn/dự án** (màu dùng đúng bảng màu ngữ nghĩa của `@ludy/ui`, tối đa **10 nhãn/việc**), giúp lọc nhanh theo `frontend`, `mobile`, `lỗi-khách-hàng` mà không làm lộ tên nhãn giữa các dự án riêng tư.
4. **Cột mốc / Đợt phát hành (`Milestones / Epics`):** Tối đa **50 cột mốc đang hoạt động/dự án**, có ngày mục tiêu tùy chọn và thanh tiến độ tự cộng từ các đầu việc mà người xem được phép thấy (`le_scope`).
5. **Đầu việc con thực sự (`Sub-issues`):** Giới hạn đúng **1 cấp** (`Việc cha -> Việc con`, giống Linear, tối đa 100 việc con/việc cha) để giao người phụ trách và theo dõi tiến độ riêng cho từng phần nhỏ.
6. **Mẫu đầu việc (`Issue Templates`):** Tối đa **20 mẫu/dự án** (ví dụ `"Báo lỗi QA"`, `"Yêu cầu tính năng"`) giúp bấm 1 lần là tự điền sẵn loại việc, mức ưu tiên, nhãn gợi ý, tiền tố tiêu đề và dàn ý mô tả.
7. **Tệp đính kèm trên đầu việc (`Task Attachments`):** Tải ảnh chụp lỗi, bản thiết kế hoặc tệp PDF tối đa **25 MiB/tệp** (tối đa **20 tệp/việc**).
8. **Vy gợi ý phân loại & phát hiện việc trùng (`projects.issue_triage_suggest`):** Khi người dùng chủ động bấm **"Gợi ý phân loại với Vy"**, Vy đọc tối đa 30 việc đang mở trong dự án và bộ nhãn hiện có để gợi ý mức ưu tiên, loại việc, nhãn phù hợp và tối đa 3 việc có dấu hiệu trùng lặp để tránh tạo việc thừa.

---

## 2. Vì sao người dùng một mình (OPC) không phải cài đặt gì thêm?

Theo cổng phạm vi `scope.md`, mọi tính năng mới của Đợt 11 đều **ẩn gọn mặc định (zero-setup)**:
- Tạo dự án mới cần **0 bước cấu hình**: mọi việc mới mặc định `priority = 'none'`, `issue_type = 'task'`, chưa cần tạo nhãn, cột mốc hay mẫu đầu việc.
- Thẻ việc trên Bảng (`Board`) và Danh sách (`List`) giữ nguyên giao diện sạch như cũ nếu không gắn nhãn, cột mốc hay việc con; chỉ hiện thêm huy hiệu gọn khi đội bắt đầu sử dụng.
- Người dùng chỉ một mình (1-person company) vẫn tạo việc và kéo thẻ ngay lập tức, nhưng khi cần sửa lỗi hoặc lên kế hoạch phát hành vẫn có sẵn Priority, Bug/Feature, Nhãn và Tệp đính kèm.

---

## 3. Tách biệt an toàn: Đầu việc con, Tệp đính kèm và Cổng khách hàng

1. **Vì sao Đầu việc con tách khỏi chuỗi ủy quyền AI (`ludy_kernel.task.parent_task_id`):**
   - Trong lõi Ludy, trường `parent_task_id` của `ludy_kernel.task` được các bộ kiểm tra bảo mật (`agents.ts` `humanRoot` và `approval.ts`) dùng để lần ngược xem chuỗi giao việc của tác tử AI có xuất phát từ con người hay không và chặn việc cấp trên/cấp dưới AI tự phê duyệt cho nhau.
   - Đợt 11 lưu quan hệ cha-con của đầu việc hoàn toàn ở `ludy_projects.project_task.parent_project_task_id` (giữ nguyên **0 sửa đổi cấu trúc** trên bảng lõi `ludy_kernel.task`). Nhờ khóa ngoại ghép `(org_id, project_id, parent_project_task_id)`, cơ sở dữ liệu chặn cứng việc nối nhầm đầu việc con sang một dự án riêng tư khác (`#2604`), và số đếm việc con chỉ tính những việc thuộc phạm vi pháp nhân (`le_scope`) của người đang xem.
2. **Vì sao Tệp đính kèm chỉ dùng nội bộ và tách khỏi `ludy_kernel.file`:**
   - Tệp đính kèm đầu việc dùng bảng riêng `ludy_projects.task_attachment` và khóa lưu trữ riêng `projects/<org_id>/<attachment_id>` (giống cơ chế bảo mật tệp ghi chú `#3561`), không dùng chung kho `ludy_kernel.file` theo mã băm SHA-256 để tránh lộ sự tồn tại tệp giữa các dự án/tổ chức.
   - Giới hạn `<= 25 MiB`, đọc luồng giới hạn dung lượng (`readBoundedStream`), kiểm tra đúng định dạng byte gốc (chống giả mạo đuôi tệp HTML/SVG độc hại), luôn tải về với tiêu đề an toàn `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff`, tự động xóa blob khi lỗi giao dịch, và dùng hàng đợi `MACHINERY` `task_attachment_blob_cleanup` để dọn sạch blob khi xóa việc, xóa dự án hoặc giải thể tổ chức (`ludy_kernel.org_purge`).
   - **Tuyệt đối không rò rỉ ra ngoài:** Toàn bộ nhãn, mức ưu tiên, loại việc, cột mốc, mẫu việc, danh sách việc con và tệp đính kèm **không bao giờ** tự lộ ra Cổng khách hàng (`#2603`), Lộ trình công khai (`#4397`) hay Đồng bộ GitHub (`#5771`). Đưa một việc cha ra Cổng khách hàng **không** tự động mở các việc con của nó cho khách xem.
3. **Vai trò của Vy & chạy 100% khi tắt AI:**
   - Vy (`gm`, đồng nghiệp và trợ lý chung theo `DESIGN.md` mục 1.1) chỉ chạy qua đồng hồ ngân sách `AI_FEATURES['projects.issue_triage_suggest'] = 'projects'` khi người dùng chủ động bấm nút, không có công cụ tự sửa dữ liệu (`tools: []`), bọc khung dữ liệu không tin cậy `<<< >>>` (`ADR-0018`), kiểm tra chặt mọi ID trả về theo danh sách cho phép, và chỉ lưu thay đổi sau khi người dùng bấm **"Áp dụng"**. Khi tắt AI hoặc hết ngân sách, toàn bộ tính năng quản lý đầu việc vẫn chạy 100%.

---

## 4. Lộ trình 4 bước & 4 quyết định đã chốt với anh JOY (`D-1` đến `D-4`)

Theo phê duyệt của anh JOY vào `2026-12-04` ([bình luận #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7397351483), [bình luận #6290](https://github.com/DOS/Ludy/issues/6290#issuecomment-7397351583)), cả 4 quyết định đều chốt theo **Phương án A** và mở 4 issue con dưới [#6290](https://github.com/DOS/Ludy/issues/6290) để triển khai lần lượt vào nhánh `dev`:

- **Bước 0 (`Step 0` Invariants, [#6338](https://github.com/DOS/Ludy/issues/6338)):** Chuyển kế hoạch & `ADR-0064` sang `Accepted`; đăng ký trước cả 6 bảng mới (trong đó `task_attachment_blob_cleanup` thuộc `MACHINERY`) vào bộ kiểm thử bất biến `rls-matrix.db.test.ts` (`PENDING_TABLES`, `ROW_FACTORIES`, `MEMBER_VY_READS`) và `member-vy-background.db.test.ts` (`PENDING_BRIEFING_SEALED_CLOSED_POLICIES`; `projects-private.db.test.ts` kiểm tra bảng trực tiếp trên DB nên cập nhật cùng migration ở Gói 1 và Gói 2).
- **Gói 1 (`Slice 1`, [#6339](https://github.com/DOS/Ludy/issues/6339) - Mức ưu tiên, Loại việc, Nhãn & Cột mốc):** Thêm `priority`, `issue_type`, `milestone_id` trên `project_task` và 3 bảng `project_milestone`, `project_label`, `project_task_label`; cập nhật `ludy_kernel.org_purge` (`shared-core`), xuất/xóa dữ liệu PDPL, `projects-private.db.test.ts`, và giao diện Bảng/Danh sách/Bộ lọc (phối hợp với `line:frontend`).
- **Gói 2 (`Slice 2`, [#6340](https://github.com/DOS/Ludy/issues/6340) - Đầu việc con, Mẫu đầu việc & Tệp đính kèm tách biệt):** Thêm `parent_project_task_id` (ràng buộc 1 cấp + chống tự trỏ), bảng `project_issue_template`, `task_attachment` và `task_attachment_blob_cleanup` (`MACHINERY`); mở API tải lên/xuống tệp đính kèm (`shared-core` trên `storage.ts`, `http.ts`, `org_purge`), `projects-private.db.test.ts` và giao diện chi tiết đầu việc (`line:frontend`).
- **Gói 3 (`Slice 3`, [#6341](https://github.com/DOS/Ludy/issues/6341) - Vy gợi ý phân loại & phát hiện trùng lặp):** Bổ sung `projects.issue_triage_suggest` có đồng hồ ngân sách, rào `<<< >>>`, kiểm tra ID theo danh sách cho phép, nút **"Gợi ý phân loại với Vy"** kèm nút **"Áp dụng"** để người dùng xác nhận.

| # | Quyết định | Phương án đã chốt (A - Khuyên dùng) | Phương án thay thế | Tác động |
| --- | --- | --- | --- | --- |
| **D-1** | **Mô hình đầu việc con & số cấp:** Gắn đầu việc con ở đâu và sâu mấy cấp? | **Lưu ở `ludy_projects.project_task.parent_project_task_id`, giới hạn đúng 1 cấp (`Việc cha -> Việc con`), đếm tiến độ theo `le_scope`, khóa cùng dự án và không chạm `ludy_kernel.task.parent_task_id`** | Cho lồng nhiều cấp tùy ý (`Epic -> Story -> Sub-task -> Sub-sub-task`) hoặc dùng chung `ludy_kernel.task.parent_task_id` | An toàn tuyệt đối cho chuỗi phê duyệt/ủy quyền AI, chống rò rỉ chéo dự án riêng tư `#2604` và giữ giao diện gọn cho SME. |
| **D-2** | **Mặc định & phạm vi Nhãn, Cột mốc, Mức ưu tiên:** Dùng theo tổ chức hay theo từng dự án? | **Mặc định không cần cài đặt (`priority = 'none'`, `issue_type = 'task'`, 0 nhãn/cột mốc/mẫu); nhãn (`<= 50/dự án`, `<= 10/việc`) và cột mốc (`<= 50/dự án`) tách riêng theo từng dự án** | Dùng bộ nhãn/cột mốc chung toàn tổ chức hoặc bắt buộc chọn Priority/Type khi tạo việc | Người làm một mình không bị vướng bước cấu hình; dự án riêng tư `#2604` không bị lộ tên nhãn hay mục tiêu ra ngoài. |
| **D-3** | **Mẫu đầu việc & Tệp đính kèm:** Lưu tệp ở đâu và có lộ ra Cổng khách hàng / GitHub không? | **Mẫu đầu việc `project_issue_template` (`<= 20/dự án`) chỉ điền sẵn gợi ý; tệp đính kèm `task_attachment` (`<= 25 MiB`, `<= 20/việc`, khóa `projects/<org_id>/<id>`) tách hẳn khỏi `ludy_kernel.file`; giữ toàn bộ ở nội bộ (đưa việc cha ra Cổng khách hàng `#2603` không tự mở việc con)** | Dùng chung `ludy_kernel.file` hoặc tự động hiển thị việc con, nhãn, tệp đính kèm lên Cổng khách hàng khi chia sẻ việc cha | Chống dò tệp qua mã băm, dọn sạch tệp khi xóa việc/dự án, và đảm bảo khách hàng ngoài chỉ thấy đúng việc đã chọn tay. |
| **D-4** | **Lộ trình gói làm & Vai trò của Vy:** Chia 4 bước và dùng Vy thế nào? | **Triển khai 4 PR (`Bước 0` -> `Gói 1` Priority/Type/Labels/Milestones -> `Gói 2` Sub-issues/Templates/Attachments -> `Gói 3` Vy `projects.issue_triage_suggest` bấm tay có nút "Áp dụng", tắt AI chạy 100%)** | Bỏ qua Vy gợi ý phân loại hoặc gộp toàn bộ 6 bảng, tải tệp và AI vào một PR lớn | Giao nhanh các trường cốt lõi ở Gói 1, kiểm duyệt bảo mật tải tệp kỹ ở Gói 2 và thêm Vy phân loại/lọc trùng an toàn ở Gói 3. |
