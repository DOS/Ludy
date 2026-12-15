# Đánh giá mức độ sẵn sàng và kế hoạch nộp Ludy lên thư mục MCP Connector của Claude và ChatGPT

Issue: [#8034](https://github.com/DOS/Ludy/issues/8034) | Trạng thái: Báo cáo đánh giá và kế hoạch triển khai (tài liệu này chưa nộp lên thư mục nào và chưa thay đổi Production) | Ngày: 2026-12-15

Bản tiếng Anh: [mcp-directory-submission.md](mcp-directory-submission.md)

## 1. Tóm tắt điều hành

Ludy hiện đã có sẵn máy chủ MCP từ xa đạt chuẩn sản xuất (`POST /mcp`, giao thức Streamable HTTP không trạng thái, hỗ trợ cả ba phiên bản MCP `2025-06-18`, `2025-11-25` và `2026-07-28`) được bảo vệ bởi máy chủ ủy quyền OAuth 2.1 tích hợp (`oidc-provider`, token JWT ký ES256, bắt buộc PKCE S256, RFC 8707 resource indicators, đăng ký ứng dụng động DCR và Client ID Metadata Documents). Cả ba luồng nghiệp vụ tài chính cho doanh nghiệp nhỏ và vừa (SME) Việt Nam trong #8034 (nhịp tài chính hằng tuần, công nợ phải thu quá hạn, và sẵn sàng khóa sổ cuối tháng) đều đã có công cụ MCP chỉ đọc (read-only), tính toán tất định, đầy đủ nhãn công cụ MCP (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) và giữ nguyên ranh giới con người phê duyệt trên nhánh `dev`.

Tuy nhiên, **Ludy chưa thể nộp ngay lên thư mục Anthropic Claude Connectors hoặc OpenAI ChatGPT Apps / Connectors** do năm khoảng trống cụ thể sau:

1. **MCP và OAuth 2.1 trên Production đang TẮT (`OAUTH_SERVER=off`), và bị chặn bởi chốt bảo vệ tách nguồn (split-origin).** Kết quả kiểm tra trực tiếp ngày 2026-12-15 cho thấy cả `https://app.ludy.vn` (giao diện SPA trên Vercel) lẫn `https://api.ludy.vn` (máy chủ kernel sau Caddy) đều trả về `HTTP/2 200 text/html` (`index.html`) cho `/mcp` và hai đường dẫn `.well-known` của OAuth. Hiện không thể bật `OAUTH_SERVER=on` trên `api.ludy.vn` vì `apps/kernel/src/config.ts` từ chối khởi động khi `APP_URL` khác nguồn với `PUBLIC_URL`.
2. **Thiếu đường dẫn xác minh tên miền của OpenAI.** Máy chủ kernel chưa có đường dẫn `/.well-known/openai-apps-challenge`.
3. **Thiếu nội dung pháp lý và trang hỗ trợ công khai.** Chính sách quyền riêng tư (`apps/web/src/content/privacy-vi.ts` và `privacy-en.ts`, phiên bản 1.5) chưa công bố về cổng MCP, quyền OAuth 2.1, và việc dữ liệu kinh doanh/liên hệ rời khỏi Ludy sang nhà cung cấp AI bên thứ ba. Trang `ludy.vn` cũng chưa có trang `/terms` (Điều khoản dịch vụ) và `/support` (Hỗ trợ) mà biểu mẫu nộp thư mục yêu cầu.
4. **Chưa kiểm thử thực tế với ứng dụng Claude/ChatGPT thật và chưa có tổ chức mẫu cho người duyệt.** Tài liệu `docs/runbooks/mcp-connect-claude-chatgpt.md` vẫn đánh dấu toàn bộ bước kết nối trên giao diện thật của Claude và ChatGPT là chưa kiểm chứng, và chưa có tổ chức SME Việt Nam dữ liệu giả lập cùng tài khoản thử nghiệm riêng cho đội duyệt của Anthropic/OpenAI.
5. **Quy mô danh mục công cụ và câu chữ cũ trong runbook.** Hồ sơ `company_read` đang mở 57 công cụ (127 công cụ nếu bật đủ quyền ghi). Cần mặc định xin quyền chỉ đọc `ludy.read` cho đợt nộp đầu tiên, kiểm tra kết quả quét tự động của thư mục với 57 công cụ (và cân nhắc gói công cụ gọn hơn nếu cần), đồng thời cập nhật dòng mô tả phạm vi quyền đã cũ trong `docs/runbooks/mcp-connect-claude-chatgpt.md`.

Ludy vẫn giữ nguyên khả năng tự vận hành (self-host) và trải nghiệm đồng nghiệp AI tích hợp sẵn; kênh thư mục chỉ là một lối kết nối tùy chọn qua chuẩn MCP mở, không phụ thuộc bắt buộc vào bất kỳ nhà cung cấp AI bên ngoài nào.

---

## 2. Kết quả kiểm tra trực tiếp Production (2026-12-15)

Đã chạy các lệnh `curl` chỉ đọc qua HTTPS vào lúc `2026-12-15T05:16Z` tới cả hai tên miền Production (`https://app.ludy.vn` và `https://api.ludy.vn`).

| Đường dẫn kiểm tra | Mã HTTP | `content-type` | Máy chủ biên | Kết quả thực tế | Kết quả kỳ vọng khi bật `OAUTH_SERVER=on` |
| --- | --- | --- | --- | --- | --- |
| `GET https://app.ludy.vn/.well-known/oauth-protected-resource/mcp` | `200` | `text/html; charset=utf-8` | `Vercel` (`x-vercel-cache: HIT`) | Trang dự phòng `index.html` của SPA | JSON RFC 9728 siêu dữ liệu tài nguyên (hoặc đặt trên `api.ludy.vn`) |
| `GET https://app.ludy.vn/.well-known/oauth-authorization-server` | `200` | `text/html; charset=utf-8` | `Vercel` (`x-vercel-cache: HIT`) | Trang dự phòng `index.html` của SPA | JSON RFC 8414 siêu dữ liệu máy chủ OAuth |
| `GET https://app.ludy.vn/mcp` | `200` | `text/html; charset=utf-8` | `Vercel` (`x-vercel-cache: HIT`) | Trang dự phòng `index.html` của SPA | `405 Method Not Allowed` (`allow: POST`) cho `GET`, `401` kèm `WWW-Authenticate` cho `POST` chưa có token |
| `GET https://api.ludy.vn/.well-known/oauth-protected-resource/mcp` | `200` | `text/html; charset=UTF-8` | `Caddy` (Ludy kernel) | Trang dự phòng `index.html` của kernel | JSON RFC 9728 (`resource: "https://api.ludy.vn/mcp"`) |
| `GET https://api.ludy.vn/.well-known/oauth-authorization-server` | `200` | `text/html; charset=UTF-8` | `Caddy` (Ludy kernel) | Trang dự phòng `index.html` của kernel | JSON RFC 8414 (`issuer: "https://api.ludy.vn"`) |
| `GET https://api.ludy.vn/mcp` | `200` | `text/html; charset=UTF-8` | `Caddy` (Ludy kernel) | Trang dự phòng `index.html` của kernel | `405 Method Not Allowed` (`allow: POST`) |

**Kết luận:** `OAUTH_SERVER=on` **chưa được bật** trên Production. Ngoài ra, Production đang chạy mô hình tách nguồn: `app.ludy.vn` (Vercel) phục vụ giao diện SPA và gọi API tới `https://api.ludy.vn` (kernel sau Caddy). Vì `apps/kernel/src/config.ts` (dòng 1766-1767) chặn khởi động khi `OAUTH_SERVER=on` mà `APP_URL` khác nguồn `PUBLIC_URL`, chúng ta cần một lát cắt kỹ thuật hỗ trợ tách nguồn trước khi có thể chạy runbook bật MCP trên Production.

Lưu ý: `https://api.ludy.vn` hiện đã đóng gói sẵn bộ SPA (`WEB_DIST`) làm trang dự phòng. Kiến trúc gọn và an toàn nhất là đặt địa chỉ MCP chính thức và trang đồng ý OAuth 2.1 ngay trên `https://api.ludy.vn` (`PUBLIC_URL=https://api.ludy.vn`, tài nguyên `https://api.ludy.vn/mcp`), trong khi vẫn giữ `APP_URL=https://app.ludy.vn` cho các liên kết email và OAuth kênh bán hàng. Cách này giữ cookie tương tác OAuth cùng nguồn (first-party) trên `api.ludy.vn`, tránh lỗi cookie khác nguồn và không cần sửa proxy trên Vercel.

---

## 3. Bảng đối chiếu yêu cầu thư mục: Claude và ChatGPT

Đối chiếu theo yêu cầu mới nhất của thư mục Anthropic Claude Connectors và OpenAI ChatGPT Apps / Connectors (tháng 12/2026).

| Hạng mục yêu cầu | Thư mục Anthropic Claude Connectors | Thư mục OpenAI ChatGPT Apps / Connectors | Trạng thái hiện tại của Ludy (nhánh `dev`) |
| --- | --- | --- | --- |
| **Địa chỉ & giao thức** | HTTPS công khai cổng 443; khuyến nghị Streamable HTTP (SSE đã lỗi thời). | Địa chỉ HTTPS sản xuất công khai (cấm localhost/ngrok/chứng chỉ tự ký); Streamable HTTP remote MCP. | **Sẵn sàng trong mã, đang TẮT trên Prod.** Streamable HTTP `POST /mcp` (`mcp-protocol.ts`), hỗ trợ `2025-06-18`, `2025-11-25`, `2026-07-28`. `GET`/`DELETE` trả `405`. |
| **OAuth 2.1 & PKCE** | OAuth 2.1 bắt buộc PKCE `S256` và công bố trong metadata; xoay vòng refresh token và mã lỗi chuẩn RFC 6749 (`invalid_grant`). | OAuth 2.1 theo chuẩn ủy quyền MCP; bắt buộc PKCE; không chấp nhận token tĩnh cho danh sách đa người dùng. | **Sẵn sàng trong mã.** `oidc-provider` ép `pkce: { required: () => true }` (`S256`), JWT ES256 (`at+jwt`), xoay vòng refresh token kèm phát hiện tái sử dụng, RFC 8707. |
| **Đăng ký ứng dụng khách** | Hỗ trợ Dynamic Client Registration (RFC 7591) và Client ID Metadata Documents (CIMD). | Hỗ trợ DCR và CIMD; tùy chọn nhập client secret trực tiếp trong cổng nhà phát triển (cấm đóng gói vào mã/ZIP). | **Sẵn sàng trong mã.** Đã bật cả DCR (`registration: { enabled: true }`, ứng dụng công khai `token_endpoint_auth_method: 'none'`) và CIMD (`clientIdMetadataDocument: { enabled: true }`). |
| **Khám phá siêu dữ liệu OAuth** | RFC 9728 (`/.well-known/oauth-protected-resource/mcp` + tiêu đề `WWW-Authenticate` khi 401) và RFC 8414 (`/.well-known/oauth-authorization-server`). | RFC 9728 (`/.well-known/oauth-protected-resource` hoặc kèm đuôi đường dẫn + `WWW-Authenticate` khi 401) và RFC 8414. | **Gần đầy đủ.** Đã có `/.well-known/oauth-protected-resource/mcp` và `/.well-known/oauth-authorization-server`; nên thêm bí danh gốc `/.well-known/oauth-protected-resource` để tăng độ tương thích. |
| **Địa chỉ chuyển hướng (Redirect URI)** | Phải chấp nhận `https://claude.ai/api/mcp/auth_callback` (Web, Desktop, Mobile, Cowork) và loopback không phân biệt cổng `http://localhost/callback`, `http://127.0.0.1/callback` (Claude Code). | Phải chấp nhận địa chỉ callback HTTPS của OpenAI / ChatGPT đăng ký qua DCR/CIMD. | **Sẵn sàng trong mã, cần thêm test chốt.** `oauth-server.ts` cho phép địa chỉ HTTPS chính xác (không ký tự đại diện, tối đa 5) và HTTP loopback cho ứng dụng native. Cần thêm bài kiểm thử chốt callback của Claude và loopback đổi cổng. |
| **Xác minh tên miền & nhà phát hành** | Kiểm tra khớp URL chính sách/hỗ trợ/tài liệu và quét tự động tại `claude.ai/directory/manage` (đạt huy hiệu Community sau quét tự động; duyệt thủ công cho huy hiệu Verified). | Bắt buộc xác minh chủ sở hữu tên miền: trả đúng chuỗi mã OpenAI cấp tại `https://<mcp-host>/.well-known/openai-apps-challenge`, kèm xác minh danh tính Tổ chức OpenAI (quyền `api.apps.write`). | **Còn thiếu cho OpenAI.** Chưa có đường dẫn `/.well-known/openai-apps-challenge`; việc xác minh Tổ chức OpenAI là thao tác một lần của chủ sở hữu. |
| **Lược đồ & nhãn công cụ** | Mọi công cụ phải có `title`, `readOnlyHint` và `destructiveHint` trung thực. Quét tự động và người duyệt kiểm tra hành vi thực tế. | Lược đồ vào/ra hợp lệ, mô tả rõ, cờ chỉ đọc so với ghi/phá hủy để ChatGPT bật hộp thoại xác nhận cho thao tác ghi. | **Sẵn sàng trong mã.** `mcp-tool-catalog.json` khóa 4 hồ sơ (`company_read`: 57 công cụ chỉ đọc; `company_all_scopes`: 127 công cụ gồm 69 đọc, 58 ghi, 2 ghi đè/phá hủy là `ludy_deal_update`, `ludy_quote_save`). Mọi công cụ đều có đủ `title` và 4 nhãn. |
| **UserInfo / giới hạn miền workspace** | Không bắt buộc cho kết nối thư mục tiêu chuẩn. | Chỉ bắt buộc nếu bật giới hạn theo tên miền doanh nghiệp trong ChatGPT (phạm vi `openid` + `email` và `UserInfo` trả `email_verified: true`). | **Chưa bật (`userinfo: false`).** Phù hợp với bản nộp công khai cho SME đợt 1; ghi rõ ngoài phạm vi đợt 1. |
| **URL pháp lý & hỗ trợ** | URL tài liệu công khai, Chính sách quyền riêng tư, liên hệ hỗ trợ, biểu tượng ứng dụng, mô tả niêm yết. | URL trang chủ, Hỗ trợ, Điều khoản dịch vụ, Chính sách quyền riêng tư đang hoạt động, cùng miền với tổ chức đã xác minh. | **Còn thiếu.** `https://ludy.vn/privacy` đã có (v1.5) nhưng chưa đề cập MCP/OAuth. Chưa có trang `/terms` và `/support` trên `ludy.vn`. |
| **Tài khoản & kịch bản kiểm thử cho người duyệt** | Tài khoản mẫu hoạt động đầy đủ với dữ liệu thực tế để người duyệt cấp quyền và gọi thử công cụ. | Tài khoản mẫu riêng + bộ kịch bản kiểm thử (thường 5 tình huống thành công + 3 tình huống lỗi/biên như dữ liệu trống hoặc bị thu hồi quyền). | **Còn thiếu.** Chưa có tổ chức SME Việt Nam dữ liệu giả lập và bộ kịch bản 5+3 cho người duyệt. |

---

## 4. Đánh giá ba luồng nghiệp vụ tài chính SME Việt Nam (#8034)

Issue #8034 yêu cầu đánh giá xem bộ công cụ MCP hiện tại có đáp ứng ba luồng dùng ngay cho SME Việt Nam với phép tính tất định, giữ nguyên phân quyền và tuyệt đối không tự thanh toán hay tự gửi tin nhắn hay không.

| Luồng nghiệp vụ | Công cụ MCP đã có trên `dev` | Tính tất định & mức độ an toàn | Khoảng trống cần bổ sung |
| --- | --- | --- | --- |
| **1. Nhịp tài chính hằng tuần (Weekly financial pulse)** | `ludy_finance_overview` (`last_30_days`, `this_month`: tiền mặt TK 111/112, lợi nhuận trước thuế, phải thu, phải trả, `outputVatUnsettled` kèm cảnh báo rõ không báo cáo như số thuế GTGT phải nộp ròng), `ludy_finance_cash_forecast` (dự báo dòng tiền 90 ngày, điểm đáy, mốc 30/60/90 ngày, `taxMarkers`), `ludy_signals` (cảnh báo liên ứng dụng kèm danh sách `checked`/`unchecked`). | 100% chỉ đọc (`ludy.read`), chốt toàn công ty một pháp nhân (từ chối nếu chỉ thấy một phần sổ hoặc nhiều pháp nhân), số tiền là chuỗi thập phân VND, không lộ tên hay dữ liệu cá nhân trong dự báo và tổng quan. | Không thiếu ở mã nguồn. Cần dữ liệu giả lập có số dư tiền, chênh lệch kỳ trước, mốc thuế và ít nhất một tín hiệu cần chú ý. |
| **2. Công nợ phải thu quá hạn (Overdue receivables)** | `ludy_finance_open_balances` (`side: 'receivable'`, `basis: 'due_date'`, phân nhóm tuổi nợ `notYet`, `d1to30`, `d31to60`, `d61to90`, `over90`, tối đa 50 đối tác), `ludy_payment_reminder_draft` (mức nhắc 1-3, tiếng Việt/Anh, danh sách hóa đơn quá hạn và lời nhắc cố định). | 100% chỉ đọc (`ludy.read`). `ludy_payment_reminder_draft` không gửi thư, không lưu gì và không trả email/SĐT/địa chỉ/tài khoản ngân hàng; người dùng gửi từ trong Ludy nơi mọi con số được tính lại từ sổ sách. | Không thiếu ở mã nguồn. Cần dữ liệu giả lập có hóa đơn quá hạn ở nhiều nhóm tuổi nợ và một khách hàng đang tạm dừng nhắc nợ (cho kịch bản biên). |
| **3. Sẵn sàng khóa sổ cuối tháng (Month-end readiness)** | `ludy_finance_month_close` (`month: "YYYY-MM"`, đếm số mục còn mở: `proposals`, `invoices`, `bank`, `cash`, `advances` TK 141, `marketplace`, `stock`, `vat`, `depreciation`, `opening_depreciation`, `lock`), `ludy_invoices_list` (tối đa 50 hóa đơn bán/mua mới nhất). | 100% chỉ đọc (`ludy.read`). Bảng kiểm khóa sổ chỉ trả số lượng (không trả số tiền, tên hay chữ tự do); hóa đơn làm sạch văn bản còn một dòng và loại trừ lương, tài khoản ngân hàng, tệp gốc. | Không thiếu ở mã nguồn. Cần dữ liệu giả lập gồm một tháng đang mở còn vài đầu việc chưa xong (sao kê chưa hạch toán, chưa khóa kỳ) và một tháng đã khóa sổ. |

**Đánh giá thu hồi quyền và đo lường phễu (funnel):**
- **Từ chối / thu hồi quyền:** Đã được khóa ở tầng cơ sở dữ liệu trên mọi lượt gọi qua `ludy_kernel.mcp_grant_verify` (trả `401` ngay lập tức khi ngắt kết nối trong Cài đặt, mất quyền chủ sở hữu/quản trị viên, tổ chức bị dừng hoặc bật công tắc dừng AI) và hạn mức `MCP_GRANT_DAILY_ROWS` (mặc định 2.000 dòng/ngày). Cần đưa trực tiếp vào 3 kịch bản lỗi/biên cho người duyệt.
- **Đo lường phễu (tôn trọng quyền riêng tư, không gắn bộ theo dõi ngoài):** Mọi lượt gọi MCP đã ghi nhật ký kiểm toán bất biến (`kernel.mcp.call` kèm `grantId`, `clientName`, `tool`, `outcome`) và lượt cấp quyền ghi `kernel.mcp.grant.approve`. Việc đo số kết nối thành công, luồng tài chính đầu tiên thành công và tỷ lệ quay lại sau 7 ngày chỉ cần một truy vấn nội bộ chỉ đọc trên `agent_grant` và `audit_event` (lượt xem trang niêm yết lấy từ bảng thống kê của Anthropic/OpenAI).

---

## 5. Danh sách việc kỹ thuật tiếp theo theo đúng thứ tự

Sắp xếp theo thứ tự phụ thuộc để mỗi PR nhỏ gọn, tự kiểm thử được và merge sạch vào `dev`:

1. **Việc 1 (Platform, P1, đường dẫn bảo vệ): Hỗ trợ `OAUTH_SERVER=on` trên mô hình tách nguồn Production (`api.ludy.vn` + `app.ludy.vn`).**
   - Cập nhật `apps/kernel/src/config.ts`, `apps/kernel/src/mcp-endpoint.ts` và `oauth-server.ts` để cho phép bật `OAUTH_SERVER=on` khi `PUBLIC_URL=https://api.ludy.vn` và `APP_URL=https://app.ludy.vn`, giữ trang đồng ý OAuth và cookie tương tác cùng nguồn trên `PUBLIC_URL` (`api.ludy.vn/oauth/interaction/:uid`).
   - Thêm bí danh gốc `GET /.well-known/oauth-protected-resource` trả cùng JSON RFC 9728 như `/.well-known/oauth-protected-resource/mcp`.
   - Thêm bài kiểm thử chốt địa chỉ callback của Claude (`https://claude.ai/api/mcp/auth_callback`) và loopback native không phân biệt cổng (`http://localhost:<port>/callback`, `http://127.0.0.1:<port>/callback`) trong `apps/kernel/test/mcp-oauth.db.test.ts`.
   - Bắt buộc qua đánh giá bảo mật độc lập của Platform PO (chạm đường dẫn bảo vệ: `mcp-endpoint.ts`, `oauth-server.ts`, `config.ts`).

2. **Việc 2 (Platform, P1, đường dẫn bảo vệ): Đường dẫn xác minh tên miền OpenAI (`/.well-known/openai-apps-challenge`).**
   - Thêm biến môi trường tùy chọn `OPENAI_APPS_CHALLENGE_TOKEN` trong `apps/kernel/src/config.ts` và phục vụ `GET /.well-known/openai-apps-challenge` (`text/plain; charset=utf-8`, `cache-control: public, max-age=300`) trong `apps/kernel/src/http.ts` khi được cấu hình (trả 404 khi chưa đặt).
   - Bổ sung unit test kiểm tra cả hai trạng thái và tiêu đề bảo mật.

3. **Việc 3 (Web / Pháp lý, P1): Cập nhật Chính sách quyền riêng tư + bổ sung trang Điều khoản dịch vụ và Hỗ trợ trên `ludy.vn`.**
   - Cập nhật `apps/web/src/content/privacy-vi.ts` và `privacy-en.ts` (tăng `PRIVACY_VERSION` và `PRIVACY_UPDATED` trong `site.ts`) với một mục riêng về **Ứng dụng AI kết nối ngoài (MCP / OAuth 2.1)**: dữ liệu nào được đọc theo từng phạm vi (`ludy.read` so với quyền ghi tùy chọn), dữ liệu rời khỏi Ludy sang nhà cung cấp AI mà người dùng chọn (như Anthropic hoặc OpenAI) theo điều khoản của bên đó, cách ngắt kết nối ngay trong Cài đặt, giới hạn dòng hằng ngày và nhật ký kiểm toán.
   - Bổ sung trang song ngữ `/terms` (`LEGAL_PAGES.terms`) và `/support` (`LEGAL_PAGES.support`, dẫn tới `PRIVACY_CONTACT_EMAIL` trong `apps/web/src/content/site.ts`, GitHub issues và hướng dẫn kết nối MCP) trên `apps/web`.
   - Sửa câu chữ phạm vi quyền đã cũ trong `docs/runbooks/mcp-connect-claude-chatgpt.md` (dòng 50 hiện vẫn ghi Ludy chỉ có `ludy.read`) và dùng làm trang tài liệu kết nối công khai.

4. **Việc 4 (Vận hành Platform, P1, cần chủ sở hữu duyệt Production): Runbook bật `OAUTH_SERVER=on` trên Production.**
   - Tạo khóa ký ES256 `OAUTH_JWKS` và `OAUTH_COOKIE_KEYS` trực tiếp trên máy chủ Production (tuyệt đối không đưa vào git), bật `OAUTH_SERVER=on`, xác nhận `TRUSTED_PROXY_HOPS=1` sau Caddy và kiểm tra `MCP_ALLOWED_ORIGINS` nếu cần.
   - Xác minh trực tiếp `https://api.ludy.vn/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` và `POST https://api.ludy.vn/mcp` trả `401` kèm `WWW-Authenticate: Bearer resource_metadata="..."`.

5. **Việc 5 (Platform / QA, P1): Tạo tổ chức SME Việt Nam dữ liệu giả lập + kiểm thử thực tế trên Claude và ChatGPT.**
   - Nạp dữ liệu giả lập cho một tổ chức mẫu trên Production (doanh nghiệp SME Việt Nam hư cấu, không chứa dữ liệu khách hàng thật) gồm số dư tiền, báo cáo kỳ trước, công nợ quá hạn nhiều nhóm tuổi, một khách hàng tạm dừng nhắc nợ và tháng đang mở có đầu việc khóa sổ.
   - Tạo tài khoản thử nghiệm riêng cho người duyệt (chỉ có quyền chủ sở hữu trên tổ chức mẫu này; tuyệt đối không lưu mật khẩu vào git).
   - Chạy kiểm thử đầu-cuối thực tế trên ứng dụng Claude (Web/Desktop) và ChatGPT (Chế độ nhà phát triển / Remote MCP) gồm 5 kịch bản thành công (nhận diện tổ chức, nhịp tài chính tuần, công nợ quá hạn + bản nháp nhắc nợ, bảng kiểm khóa sổ, tín hiệu liên ứng dụng) và 3 kịch bản lỗi/biên (quyền bị thu hồi trả 401, khách hàng không có nợ quá hạn / tạm dừng nhắc, kỳ trống hoặc ngoài phạm vi). Cập nhật trạng thái đã kiểm chứng trong `docs/runbooks/mcp-connect-claude-chatgpt.md`.

6. **Việc 6 (Growth / Platform, P2): Hồ sơ niêm yết thư mục và truy vấn đo lường phễu.**
   - Chuẩn bị bộ tài sản niêm yết tiếng Anh/song ngữ: tên ứng dụng (`Ludy`), mô tả ngắn và dài, biểu tượng 512x512 (dùng lại `icon-maskable-512.png`), ảnh chụp màn hình 3 luồng tài chính SME và tệp `mcp.json` nếu cổng OpenAI yêu cầu.
   - Viết truy vấn nội bộ chỉ đọc trên `agent_grant` và `audit_event` (`kernel.mcp.call`) để theo dõi số kết nối cấp quyền hằng tuần, lượt hoàn thành luồng tài chính đầu tiên và tỷ lệ dùng lại sau 7 ngày.

---

## 6. Phân tách trách nhiệm: Agent làm gì vs Chủ sở hữu (JOY) làm gì

Tuân thủ quy tắc Agent tự thực thi trước và chốt phê duyệt Production của Ludy, agent thực hiện toàn bộ phần kỹ thuật và chỉ đưa lên chủ sở hữu những bước bắt buộc con người hoặc quyết định duyệt.

| Bước thực hiện | Bên thực hiện | Nội dung cụ thể |
| --- | --- | --- |
| Sửa mã hỗ trợ `OAUTH_SERVER=on` tách nguồn + bí danh RFC 9728 + test | **Agent (Platform worker)** | Tự lập trình, mở PR vào `dev`, vượt CI và duyệt bảo mật độc lập, rồi merge. |
| Đường dẫn `/.well-known/openai-apps-challenge` + test | **Agent (Platform worker)** | Tự lập trình, mở PR vào `dev`, vượt CI và duyệt bảo mật, rồi merge. |
| Bổ sung mục MCP vào Chính sách quyền riêng tư + trang `/terms` và `/support` trên `ludy.vn` | **Agent (Web worker) + Chủ sở hữu duyệt chữ pháp lý** | Agent soạn và mở PR; chủ sở hữu duyệt nội dung pháp lý cuối cùng mang tên `DOS LTD`. |
| Bật `OAUTH_SERVER=on` và `OPENAI_APPS_CHALLENGE_TOKEN` trên Production | **Chủ sở hữu duyệt runbook; Agent (PO) thực thi** | PO viết runbook; chủ sở hữu duyệt một lần trong chat; PO chạy đúng từng bước và kiểm tra trực tiếp qua HTTPS. |
| Tạo tổ chức mẫu giả lập + chạy kiểm thử thực tế trên Claude/ChatGPT | **Agent (Platform worker / browser subagent)** | Agent nạp dữ liệu mẫu và kiểm thử luồng OAuth + 5+3 kịch bản (chủ sở hữu chỉ đăng nhập/2FA một lần nếu trình duyệt chưa có phiên). |
| Cổng nhà phát hành Anthropic (`claude.ai/directory/manage`) & xác minh Tổ chức OpenAI (`api.apps.write`) | **Chủ sở hữu (JOY) đăng nhập/xác nhận pháp lý một lần** | Xác minh danh tính cá nhân/doanh nghiệp, ký xác nhận điều khoản nhà phát hành và bấm gửi duyệt cuối cùng; agent chuẩn bị sẵn toàn bộ mô tả, URL và kịch bản kiểm thử. |

---

## 7. Rủi ro và quyết định mở cần chủ sở hữu cân nhắc

1. **Địa chỉ MCP công khai (`https://api.ludy.vn/mcp` hay `https://app.ludy.vn/mcp`):** Khuyến nghị dùng `https://api.ludy.vn/mcp` vì kernel đã chạy trực tiếp sau Caddy, cookie tương tác OAuth nằm cùng nguồn (first-party) và không chịu rủi ro độ trễ hay giới hạn timeout của proxy Vercel.
2. **Phạm vi quyền đợt nộp đầu tiên (chỉ `ludy.read` hay gồm cả quyền ghi):** Khuyến nghị chỉ xin `ludy.read` trong đợt nộp đầu. Mọi công cụ lộ ra đều là `readOnlyHint: true`, `destructiveHint: false`, giúp rút ngắn thời gian duyệt bảo mật ở cả Anthropic và OpenAI, đồng thời đã phủ trọn cả 3 luồng tài chính SME Việt Nam của #8034.
3. **Số lượng công cụ trong `company_read` (57 công cụ):** Kết quả quét tự động và kiểm thử thực tế ở Việc 5 sẽ cho biết Claude và ChatGPT xử lý mượt 57 công cụ chỉ đọc hay cần một hồ sơ khởi đầu gọn hơn tập trung vào tài chính/cốt lõi.
4. **Thẩm quyền nộp thư mục:** Theo đúng phạm vi #8034, tài liệu này **chưa ủy quyền nộp niêm yết hay liên hệ bên ngoài**. Sau khi hoàn tất và kiểm chứng Việc 1 đến Việc 5 trên Production, Platform PO sẽ trình báo cáo kết quả để chủ sở hữu quyết định đồng ý nộp hay chưa.
