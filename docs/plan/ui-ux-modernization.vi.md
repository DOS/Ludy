# Hiện đại hóa giao diện & trải nghiệm người dùng UI/UX (Gói 1 đến Gói 4): Bản đặc tả tổng thể

> **Trạng thái: Đã duyệt (Accepted, anh JOY chốt phương án A1 ngày 2026-12-16).** Ngày: 2026-12-16. Issue: [#9197](https://github.com/DOS/Ludy/issues/9197). Tuyến: `line:platform`, `priority:P1`.
>
> Bản đặc tả kỹ thuật tiếng Anh: [ui-ux-modernization.md](ui-ux-modernization.md). Tham chiếu liên quan: [DESIGN.md](../../DESIGN.md) (mục 3.6 Chuyển động & Modern Web Guidance, mục 4.7 nhịp điệu giao diện, mục 7 WCAG 2.2 AA), [scope.md](../product/scope.md) (cổng OPC/SME AI-first) và [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md) (mã nguồn mở AGPL tự chạy bằng `docker compose up`).

Giải thích nhanh thuật ngữ kỹ thuật (lần đầu sử dụng):
- **Tầng kết xuất GPU (`GPU compositor`):** Tầng xử lý đồ họa riêng của trình duyệt cho các thuộc tính `transform`, `translate`, `scale`, `opacity`. Chỉ làm chuyển động trên tầng này giúp giao diện mượt 60 khung hình/giây mà không làm nặng CPU hay giật trang.
- **Đường cong lò xo CSS `linear()`:** Cách viết hiệu ứng bật/nhún vật lý tự nhiên bằng thuần CSS ngay trong trình duyệt, không cần cài thư viện JavaScript nặng như Framer Motion hay GSAP (**0 KB** mã nguồn phụ).
- **`@starting-style` & `allow-discrete`:** Chuẩn CSS mới giúp hộp thoại (`Dialog`), ngăn kéo bên (`Sheet`, gồm ngăn kéo **Vy**), trình đơn thả xuống và thông báo nổi mở/đóng mượt mà thay vì bật tắt đột ngột.
- **`View Transitions API`:** Chuẩn trình duyệt giúp chuyển đổi mượt giữa các màn hình hoặc khi sắp xếp lại thẻ/hàng mà vẫn giữ thanh điều hướng cố định, không nhấp nháy.
- **`INP` & `CLS`:** Hai chỉ số tốc độ cốt lõi của trình duyệt: `INP` đo độ trễ từ lúc người dùng bấm chuột/phím tới khi màn hình phản hồi (mục tiêu dưới `200ms`); `CLS` đo độ xê dịch bố cục khi trang đang tải (mục tiêu bằng `0` với khung xương tải trang).
- **An toàn bộ gõ tiếng Việt (`Vietnamese IME / isComposing`):** Khi gõ Telex/VNI và bấm `Enter` để xác nhận dấu tiếng Việt (đặc biệt trên Safari/macOS), kiểm tra `isComposing` (kèm mã dự phòng `keyCode === 229`) ngăn trình duyệt gửi tin nhắn hoặc lưu biểu mẫu quá sớm khi chữ chưa bỏ dấu xong.
- **`prefers-reduced-motion`:** Tùy chọn giảm chuyển động trên hệ điều hành của người dùng nhạy cảm với hiệu ứng trượt/phóng to. Ludy xử lý riêng cho từng thành phần (không dùng mẹo ép toàn cục `0.01ms` gây giật cục).
- **`content-visibility: auto`:** Thuộc tính CSS giúp trình duyệt cô lập vùng tính toán bố cục cho từng cột Kanban hoặc danh sách dài, tránh tính lại toàn trang mỗi khi kéo thả hoặc sửa một dòng.

---

## 1. Mục tiêu, Cổng OPC/SME AI-first & Phần cố tình không làm

### 1.1 Mục tiêu sản phẩm

Chủ doanh nghiệp một người (OPC), nhà sáng lập và kế toán tại Việt Nam dùng Ludy hàng ngày để duyệt chứng từ, quản lý công việc, theo dõi cơ hội CRM và trả lời hộp thư khách hàng trên cả máy tính lẫn điện thoại. Bản đặc tả này nâng cấp toàn diện cảm giác phản hồi tức thì và độ tinh tế của Ludy lên ngang tầm Linear, Vercel, Raycast bằng **4 gói triển khai nối tiếp, thuần chuẩn web hiện đại, 0 KB thư viện hoạt ảnh nặng**:

1. **Gói 1 (`packages/ui`):** Bộ chuẩn chuyển động trên tầng GPU, đường cong lò xo `linear()` (có dự phòng `ease-out`), phản hồi chạm/nhấn (`scale: 0.97`) và viền tiêu điểm bàn phím `:focus-visible`, hiệu ứng mở/đóng `@starting-style` cho toàn bộ hộp thoại/ngăn kéo (kể cả ngăn kéo **Vy**), và `prefers-reduced-motion` theo từng quy tắc.
2. **Gói 2 (`apps/app`):** Chuyển trang mượt bằng `View Transitions` trên TanStack Router (ghim cố định thanh trên cùng và thanh bên), tải trước theo ý định trỏ chuột (`defaultPreload: 'intent'`), cô lập bố cục `content-visibility: auto` cho bảng dài/bảng Kanban, và xử lý dứt điểm **38 lỗi `legacy-scan`** (trọng tâm là an toàn phím `Enter` cho bộ gõ tiếng Việt IME, tự động điền biểu mẫu và chuyển sáng/tối không chớp).
3. **Gói 3 (`apps/app`):** Phản hồi lạc quan tức thì **0 ms** (`Optimistic UI`, tự hoàn tác khi lỗi) cho thao tác hàng ngày, sắp xếp thẻ/danh sách mượt bằng `group-element-transitions`, thẻ xem nhanh khi di chuột (`Hovercard`), khung xương tải trang khớp kích thước thật (`CLS = 0`), và đánh bóng bảng lệnh `Cmd/Ctrl+K`.
4. **Gói 4 (`apps/web`, `ludy.vn` / `ludy.so`):** Hiệu ứng hiện nội dung theo cuộn thuần CSS (`animation-timeline: view()`, **0 KB JS**) và chuyển trang mượt giữa trang chủ với các trang ứng dụng (`@view-transition`), giữ xanh 100% kiểm tra tốc độ Lighthouse và trợ năng axe.

### 1.2 Đạt cổng OPC/SME AI-first ([scope.md](../product/scope.md))

- **Phù hợp thực tế:** Tăng tốc độ cảm nhận và giảm lỗi gõ tiếng Việt ngay trong những thao tác SME làm hàng ngày/hàng tuần.
- **Gọn nhẹ, dùng ngay không cần cài đặt:** Tự động áp dụng cho mọi tổ chức và tôn trọng cài đặt giảm chuyển động / giao diện sáng-tối của thiết bị.
- **Vai trò AI rõ ràng & chạy 100% khi tắt AI:** Làm mượt ngăn kéo **Vy**, giữ rõ dấu hiệu nhận diện đề xuất AI (`<CoworkerAttribution>`, `<ProposalSurface>`), không tốn thêm lượt gọi mô hình AI, và hoạt động trọn vẹn khi tắt AI.
- **Con người duyệt tiền, tin nhắn và chi tiêu:** Phản hồi lạc quan 0 ms chỉ áp dụng cho thao tác công việc có thể hoàn tác an toàn (đánh dấu việc xong, chuyển cột cơ hội CRM, đánh dấu đã đọc/hoãn thông báo). Ghi sổ kế toán, duyệt tài chính và gửi tin nhắn vẫn chờ xác nhận từ máy chủ kèm `<Button loading>` rõ ràng.
- **Tự vận hành AGPL (`docker compose up`):** Thuần CSS/DOM/Router ở tầng giao diện, không thêm dịch vụ ngoài hay phụ thuộc nội bộ DOS.

### 1.3 Những phần cố tình KHÔNG làm

- Không cài thư viện hoạt ảnh JavaScript nặng (Framer Motion, GSAP, Lottie, `scroll-timeline-polyfill`).
- Không tạo chuyển động nhún nảy quá đà, hiệu ứng kính mờ trang trí, bóng màu hay trạng thái nhấp nháy trên màn hình kế toán.
- Không giữ mẹo ép toàn cục `animation-duration: 0.01ms` cho chế độ giảm chuyển động.
- Không thêm hộp chat riêng cho đồng nghiệp ứng dụng (Vy vẫn là đầu mối trò chuyện duy nhất).

---

## 2. Nguyên tắc chuẩn web, Trợ năng WCAG 2.2 AA & Dự phòng trình duyệt

- **Chỉ dùng thuộc tính GPU compositor:** Chỉ tạo chuyển động bằng `transform`, `translate`, `scale`, `opacity`; tuyệt đối không làm chuyển động trên `width`, `height`, `top`, `left`, `margin`, `padding`.
- **`prefers-reduced-motion` theo từng quy tắc:**
  - Dùng `@media (prefers-reduced-motion: no-preference)` khi chế độ giảm chuyển động cần tắt hẳn chuyển động (trượt, phóng to/thu nhỏ, hiện theo cuộn, chuyển trang).
  - Dùng `@media (prefers-reduced-motion: reduce)` khi cần rút ngắn nhẹ (ví dụ làm mờ hộp thoại còn `100ms`, tắt hoạt ảnh `::view-transition-*`).
  - Giữ nguyên vòng xoay tải thiết yếu (`<Spinner>`, nút `<Button loading>` theo WCAG 2.3.3) và phản hồi đổi màu/viền tiêu điểm.
- **Tuân thủ đầy đủ WCAG 2.2 AA:** Viền `:focus-visible` đạt độ tương phản tối thiểu `3:1` ở cả hai giao diện sáng/tối; vùng chạm tối thiểu `24x24px` trên máy tính và `>= 44px` trên điện thoại; nút ẩn hiện theo di chuột phải hiện khi dùng bàn phím (`:focus-within`) và hiện sẵn trên thiết bị cảm ứng (`@media (hover: none)`); luôn điều hướng tiêu điểm bàn phím về tiêu đề trang mới sau khi `View Transition` kết thúc; không quá 3 lần chớp/giây.

### Bảng chính sách dự phòng theo trình duyệt

| Công nghệ | Mức hỗ trợ trình duyệt | Phương án dự phòng an toàn trong Ludy |
| --- | --- | --- |
| Đường cong lò xo CSS `linear()` | Hỗ trợ rộng rãi (Chrome 113+, Firefox 112+, Safari 17.2+) | Viết `ease-out` ngay trước `linear(...)` viết trực tiếp (không đi qua biến CSS `--...`) để trình duyệt cũ tự dùng `ease-out`. |
| `@starting-style` + `allow-discrete` + `overlay` | Hiệu ứng mở hỗ trợ rộng; hiệu ứng đóng `overlay` đang giới hạn ở Firefox/Safari | Tách riêng `transition-behavior: allow-discrete` sau `transition`. Mở mượt trên mọi trình duyệt hiện đại; đóng tự hạ về đóng tức thì an toàn (hoặc dùng `data-closing` + `getAnimations()` khi cần cho `<dialog>`). |
| `document.startViewTransition` & `view-transition-class` | Chrome 111+/125+, Safari 18+/18.2+, Firefox 144+ | Kiểm tra `if (!document.startViewTransition)` rồi cập nhật giao diện ngay kèm chuyển tiêu điểm bàn phím. |
| `content-visibility: auto` | Chrome 108+, Firefox 130+, Safari 26+ | Dự phòng bằng `@supports not (content-visibility: auto) { contain: layout style paint; }`. |
| An toàn bộ gõ IME (`isComposing`) | Safari có lỗi thứ tự sự kiện (WebKit 165004) | Kết hợp `event.isComposing \|\| event.keyCode === 229` (hoặc cửa sổ `50ms` sau `compositionend` bằng `event.timeStamp`). |
| Cuộn thuần CSS `animation-timeline: view()` | Chrome 115+, Safari 26+, Firefox 159+ | Bọc trong `@media (prefers-reduced-motion: no-preference)` và `@supports ((animation-timeline: view()) and (animation-range: entry))`. Trình duyệt cũ hiển thị nội dung rõ ràng ngay (`opacity: 1`), 0 KB JS dự phòng. |
| Chuyển trang đa tài liệu `@view-transition` | Chrome 126+, Edge 126+, Safari 18.2+ (Firefox chưa hỗ trợ) | Nâng cao lũy tiến thuần CSS; trình duyệt chưa hỗ trợ chuyển trang bình thường tức thì. |
| Thẻ xem nhanh `HoverCard` | `popover` & định vị neo hỗ trợ tốt; `interestfor` còn mới | Dùng `HoverCard`/`Popover` của `@ludy/ui` kèm `role="tooltip"` và `aria-describedby`; bấm trực tiếp vào liên kết luôn mở trang đích bình thường. |

---

## 3. Chi tiết 4 gói triển khai

### 3.1 Gói 1 (`packages/ui`): Nền tảng chuyển động vật lý 0 KB & linh kiện chạm mượt

- **Bộ mốc thời gian gọn gàng:** `100ms` (nhấn nút, làm mờ giảm chuyển động), `150ms` (nút, hover/focus, tooltip nhỏ), `220ms` (hộp thoại, popover, menu, toast), `280ms` (ngăn kéo bên `Sheet`, gồm ngăn kéo **Vy**).
- **Đường cong lò xo tiết chế:** `ease-out` dự phòng đứng trước `linear(0, 0.42 18%, 1.03 45%, 0.99 72%, 1)` viết trực tiếp; không áp dụng độ vọt lò xo lên `opacity`.
- **Phản hồi nút & tiêu điểm:** Nhấn giữ co nhẹ `scale: 0.97` (chỉ khi không bật giảm chuyển động), giữ nguyên quy tắc không phóng to nút khi di chuột, viền `:focus-visible` rõ nét đạt tương phản `>= 3:1`.
- **Hiệu ứng mở/đóng cho mọi lớp nổi:** Áp dụng `@starting-style` + `transition-behavior: allow-discrete` + `overlay` cho `Dialog`, `Sheet`/`Drawer` (kể cả ngăn kéo **Vy**), `Popover`, `DropdownMenu`, `Tooltip` và `Toast`.
- **Loại bỏ mẹo toàn cục `0.01ms`:** Chuyển sang `prefers-reduced-motion` theo từng quy tắc, đồng bộ cập nhật kiểm thử vòng xoay (`spinner-reduced-motion.test.ts`) và khối token `DESIGN.md`.

### 3.2 Gói 2 (`apps/app`): View Transitions, Tải trước thông minh, Tối ưu INP & 38 lỗi `legacy-scan`

- **TanStack Router View Transitions có kiểm soát:** Ghim cố định Thanh trên cùng (`48px`) và Thanh bên (`240px`) bằng `view-transition-name` riêng để khung ứng dụng không bao giờ nhấp nháy; vùng nội dung `<main>` chuyển mượt `150ms`, tắt hoàn toàn khi người dùng bật giảm chuyển động, và giữ nguyên điều hướng tiêu điểm bàn phím (`#2115`).
- **Tải trước theo ý định (`defaultPreload: 'intent'`):** Khi di chuột hoặc dùng bàn phím di chuyển qua mục thanh bên, trình duyệt tự nạp sẵn mã màn hình và dữ liệu truy vấn trước khi bấm.
- **Tối ưu tốc độ phản hồi `INP` trên bố cục dày:** Áp dụng `content-visibility: auto` + `contain-intrinsic-size` (có dự phòng `contain: layout style paint`) cho cột Kanban (Dự án, Cơ hội CRM) và bảng dữ liệu dài (Chứng từ, Sổ sách, Hộp thư).
- **Xử lý triệt để 38 lỗi `modern-web-guidance legacy-scan`:**
  1. **An toàn phím `Enter` khi gõ tiếng Việt IME:** Bảo vệ toàn bộ ô nhập liệu có phím tắt `Enter` (khung hỏi Vy, khung trả lời Hộp thư, sửa tên việc/ghi chú tại chỗ, `Cmd+K`, hộp thoại) bằng `event.isComposing || event.keyCode === 229` để bấm `Enter` xác nhận dấu tiếng Việt không bao giờ gửi nhầm nửa câu.
  2. **Tự động điền & dán mã:** Chuẩn hóa thuộc tính `autoComplete` và đảm bảo dán mã OTP/xác thực 2 lớp mượt mà.
  3. **Chuyển sáng/tối không chớp:** Giữ đồng bộ trước khi vẽ màn hình (`theme-boot.js`) và `theme-runtime.ts` sạch sẽ, không lóe sáng trắng khi đổi chế độ.
  4. **Dọn sạch các mẫu CSS/DOM cũ còn lại** từ báo cáo `legacy-scan`.

### 3.3 Gói 3 (`apps/app`): Phản hồi tức thì 0 ms, Sắp xếp mượt, Hovercard, Skeleton `CLS = 0` & `Cmd+K`

- **Phản hồi lạc quan 0 ms (`Optimistic UI`) kèm tự hoàn tác:** Áp dụng cho các thao tác công việc lặp lại an toàn (đánh dấu hoàn thành/đổi trạng thái việc, kéo cột cơ hội CRM, đánh dấu đã đọc/hoãn hộp thư và thông báo). Nếu máy chủ báo lỗi, giao diện tự trả về trạng thái cũ ngay lập tức kèm thông báo tiếng Việt rõ ràng. Riêng ghi sổ tài chính và gửi tin nhắn ngoài luôn chờ xác nhận máy chủ để đảm bảo chính xác tuyệt đối.
- **Sắp xếp danh sách & bảng Kanban mượt (`group-element-transitions`):** Gán `view-transition-name` duy nhất theo thẻ/dòng và `view-transition-class` dùng chung, tắt hiệu ứng trên `:root` và đặt `pointer-events: none` cho lớp chuyển tiếp để thao tác khác không bị khựng.
- **Thẻ xem nhanh (`HoverCard`):** Di chuột hoặc đưa tiêu điểm bàn phím vào tên Khách hàng/Nhà cung cấp hoặc số Chứng từ sẽ hiện nhanh thông tin bổ trợ (MST, số điện thoại, công nợ hoặc trạng thái chứng từ, tổng tiền), đúng chuẩn ARIA (`role="tooltip"`, `aria-describedby`), không tự cướp tiêu điểm bàn phím.
- **Khung xương tải trang `CLS = 0`:** Khớp chính xác chiều cao dòng bảng (`36px`), thanh chỉ số `StatStrip`, tiêu đề trang để màn hình không nhảy bố cục khi dữ liệu về.
- **Đánh bóng bảng lệnh `Cmd/Ctrl+K`:** Mở mượt bằng `@starting-style`, chọn lệnh bằng `Enter` an toàn với bộ gõ tiếng Việt, tìm không dấu tức thì và chiều cao danh sách ổn định.

### 3.4 Gói 4 (`apps/web`, `ludy.vn` / `ludy.so`): Cuộn thuần CSS & Chuyển trang mượt

- **Hiện nội dung theo cuộn thuần CSS (`0 KB JS`):** Dùng `animation-timeline: view()` + `animation-range: entry` bọc kép trong `@media (prefers-reduced-motion: no-preference)` và `@supports (...)`. Nội dung mặc định luôn hiển thị rõ (`opacity: 1`) ở trạng thái nghỉ để không bao giờ bị khoảng trắng trên trình duyệt cũ hay máy tìm kiếm.
- **Chuyển trang mượt giữa các trang `ludy.vn`:** Bật `@view-transition { navigation: auto; }` (chỉ khi không bật giảm chuyển động) và ghim thanh đầu trang `<header>` khi chuyển giữa trang chủ `/` với `/cong-tac`, `/ke-toan`, `/engage`, `/nhan-su`, `/esign`.
- **Giữ xanh cổng chất lượng CI:** Đảm bảo `perf.spec.ts` (LCP `< 2.5s`, INP `< 200ms`, CLS `< 0.1`) và `a11y.spec.ts` (axe 0 lỗi trên 360px và máy tính, cả sáng và tối) đều xanh.

---

## 4. Bảng thứ tự lát cắt triển khai (Slices 0 đến 6)

| Lát cắt | Gói | Phạm vi & Tệp chính | Kiểm chứng / Cổng CI | Phụ thuộc |
| --- | --- | --- | --- | --- |
| **Slice 0** | Đặc tả & Hệ thống thiết kế | `docs/plan/ui-ux-modernization.md`, `docs/plan/ui-ux-modernization.vi.md`, `DESIGN.md` (`#9197`) | `pnpm docs:check`, `pii-scan`, CI `Docs check` & `design-tokens.test.ts` | Anh JOY duyệt A1 (xong 2026-12-16) |
| **Slice 1** | Gói 1 (`packages/ui`) | Token chuyển động, `linear()` + `ease-out`, `scale: 0.97` & `:focus-visible`, `@starting-style` + `allow-discrete` + `overlay` cho toàn bộ hộp thoại/ngăn kéo Vy, `prefers-reduced-motion` theo quy tắc | CI `design-tokens.test.ts`, `spinner-reduced-motion.test.ts`, Playwright a11y & giảm chuyển động | Slice 0 |
| **Slice 2** | Gói 2A (`apps/app`) | Sửa đủ 38 lỗi `legacy-scan`: an toàn `Enter` bộ gõ tiếng Việt IME, autofill/dán mã, đổi sáng/tối không chớp | `legacy-scan` về 0 lỗi; CI unit + Playwright IME/theme | Slice 0 |
| **Slice 3** | Gói 2B (`apps/app`) | TanStack Router View Transitions (ghim Top Bar & Sidebar, chuyển tiêu điểm), `defaultPreload: 'intent'`, `content-visibility: auto` cho bảng/Kanban | CI Playwright điều hướng/tiêu điểm (`#2115`) & kiểm tra INP | Slice 1 |
| **Slice 4** | Gói 3A (`apps/app`) | Phản hồi lạc quan 0 ms + tự hoàn tác (Việc, CRM, Hộp thư, phân loại duyệt); `group-element-transitions` cho danh sách/Kanban | CI unit + Playwright hoàn tác lỗi & thao tác bàn phím (WCAG 2.5.7) | Slice 1, Slice 3 |
| **Slice 5** | Gói 3B (`apps/app` + `packages/ui`) | `HoverCard` xem nhanh Đối tác/Chứng từ, khung xương `CLS = 0`, đánh bóng `Cmd/Ctrl+K` | CI Playwright `axe`, `CLS = 0` khi tải bảng/tổng quan, `Cmd+K` an toàn IME | Slice 1, Slice 2 |
| **Slice 6** | Gói 4 (`apps/web`) | Hiệu ứng cuộn thuần CSS `animation-timeline: view()` (0 KB JS), `@view-transition` chuyển trang, `prefers-reduced-motion` theo quy tắc | CI `apps/web/test/perf.spec.ts`, `a11y.spec.ts`, `design-tokens.test.ts` | Slice 0 |

---

## 5. Quy chuẩn áp dụng lâu dài cho mọi PR giao diện

- Mọi PR chỉnh sửa HTML/CSS hoặc tương tác giao diện trong `packages/ui`, `apps/app`, `apps/web` đều bắt buộc tra cứu trước qua `pnpx modern-web-guidance@latest search` và `retrieve` để bám đúng chuẩn trình duyệt mới nhất và chính sách dự phòng.
- Tuân thủ lệnh tài nguyên máy cục bộ (2026-11-26): máy cục bộ chỉ chạy lệnh nhẹ (`pnpm lint`, `pnpm docs:check`, `pii-scan`, `legacy-scan`), toàn bộ typecheck, Vitest và Playwright chạy trên GitHub Actions CI.
