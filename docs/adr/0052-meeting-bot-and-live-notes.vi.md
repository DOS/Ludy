# Bot họp và ghi chú trực tiếp (L4): tóm tắt cho JOY

> Bản tóm tắt tiếng Việt của [ADR-0052](https://github.com/DOS/Ludy/blob/main/docs/adr/0052-meeting-bot-and-live-notes.md), ngày 2026-11-13. Bản tiếng Anh là bản chính. Trạng thái: **L4a (ghi chú trực tiếp, không bot) đã được bạn đồng ý ngày 2026-11-13** (câu 1 và câu 5, trả lời trong cuộc trò chuyện với Meetings PO), đang làm theo từng phần: phần ghi và gửi âm thanh lên máy chủ là #3109, phần chép lời và ghi chú trực tiếp là #3110. **L4b (các bot) vẫn chỉ là đề xuất, chưa quyết, chưa làm gì**: còn năm câu chưa trả lời (2, 3, 4, 6, 7, 8). Việc này là issue [#2592](https://github.com/DOS/Ludy/issues/2592) (L4), đang nằm ở Icebox (kho tạm, chưa làm).

> **Cập nhật 2026-12-02 (chỉ về sự kiện, không đổi quyết định):** bạn đã trả lời **có** cho bot họp (L4b); các câu hỏi con 2-4 và 6-8 vẫn chờ bạn. Các trang chính thức của Zoom và Google đã được mở và đối chiếu ngày 2026-12-02 (chi tiết, đường dẫn và ngày truy cập trong bản tiếng Anh). **Đã xác nhận:** Google tắt Meet Media API ngày 2027-01-15 (Google khuyên dùng Meet REST API); ứng dụng RTMS của Zoom phải là "General app"; ứng dụng chỉ dùng trong chính tài khoản Zoom của người làm ra nó thì không cần Zoom duyệt, còn ứng dụng dùng cho tài khoản khác (như khách của Ludy Cloud) thì phải qua App Review; mọi người trong cuộc họp thấy thông báo "nội dung cuộc họp đang được gửi tới một hoặc nhiều ứng dụng", chủ phòng bấm Cho phép hoặc Từ chối (có thể chọn "luôn cho phép"); webhook của Zoom ký bằng HMAC SHA-256 với mã bí mật của webhook. **Chưa xác nhận được:** giá mỗi phút và **ai là người trả tiền** khi ứng dụng ghi luồng cuộc họp của tài khoản khác (các trang chính thức chỉ nói cần "Developer Pack credits trên tài khoản của bạn" và đẩy mức lớn sang bộ phận bán hàng; phải hỏi Zoom bằng văn bản trước khi làm), việc cài đặt đồng ý ghi hình của Zoom có áp dụng cho ứng dụng bên thứ ba hay không, và cách để chủ phòng hoặc quản trị viên gỡ hẳn một ứng dụng (các trang không mô tả).

## Vấn đề

Hiện nay Ludy ghi cuộc họp trực tuyến bằng tiện ích Chrome hoặc Edge (ghi âm thanh của tab), bằng micro trong app, hoặc bằng tải file lên. Bạn đã chọn cách này thay vì bot vì bot làm phiền người khác. L4 hỏi: có nên làm một **bot tự vào cuộc họp Meet, Zoom hoặc Teams**, và **ghi chú ngay trong lúc họp** không?

Bot chỉ thêm được ba thứ mà tiện ích chưa có: (1) ghi được cuộc họp trong **app Zoom và app Teams trên máy tính** (hiện phải tải file lên); (2) ghi cuộc họp khi người ghi không ngồi trước máy; (3) **ghi chú trực tiếp** (hiện bản chép lời đến sau cuộc họp vài phút).

## Điều đã tra được (ngày 2026-11-13)

Lưu ý: phiên làm việc này bị chặn không mở được trang của Google và Microsoft, nên số liệu lấy từ kết quả tìm kiếm có trích trang gốc, kèm một số bài trên diễn đàn (không chính thức). **Mọi điểm đánh dấu chưa kiểm chứng phải đọc lại trên trang nhà cung cấp trước khi làm.**

- **Google Meet: không còn đường chính thức để lấy âm thanh trực tiếp.** Google đã báo ngừng Meet Media API (cách duy nhất), tắt hẳn ngày **2027-01-15**. Còn lại: lấy bản chép lời **sau cuộc họp** qua Meet REST API, nhưng chỉ khi chủ cuộc họp dùng gói Workspace trả phí và có người bật chép lời. Muốn bot vào Meet chỉ còn cách không chính thức (trình duyệt tự vào bằng link), không có hợp đồng nào đảm bảo.
- **Zoom: có đường chính thức, tên là RTMS** (luồng âm thanh theo thời gian thực cho app của bên thứ ba). Cần tạo app Zoom, mua "credit" dành cho nhà phát triển, và Zoom duyệt app nếu cho người ngoài tài khoản mình dùng. Giá chưa rõ (diễn đàn nói khoảng 0,01 USD một phút, các bài nói khác nhau, chỉ gói trả phí). Zoom nói có thông báo trong cuộc họp khi một app đang đọc dữ liệu.
- **Microsoft Teams: có đường chính thức nhưng nặng nhất.** Bot phải chạy trên máy Windows trên Azure, và **quản trị viên của từng công ty khách** phải đồng ý. Công ty nhỏ hiếm có người làm việc đó.
- **Cách không cần ai duyệt:** dùng dịch vụ bot của bên thứ ba (một nhà cung cấp tính 0,50 USD một giờ ghi, cộng 0,15 USD một giờ chép lời): tiện nhưng âm thanh đi qua công ty đó, có thể ra nước ngoài; hoặc tự viết bot bằng trình duyệt: dễ hỏng, chưa đọc điều khoản.

## Đề xuất

1. **Tách L4 làm hai.** **L4a: ghi chú trực tiếp, không cần bot**, chạy trên âm thanh mà tiện ích hoặc app đã ghi sẵn (cứ khoảng 15 giây gửi lên một đoạn). Không cần tài khoản hay duyệt của hãng nào, dùng được cho Meet, và Teams, Zoom mở trong trình duyệt. **L4b: bot Zoom qua RTMS**, chỉ làm khi có khách thí điểm đòi. Bot Meet và bot Teams: không lên kế hoạch.
2. **Ghi chú trực tiếp** bật riêng cho từng cuộc họp (mặc định tắt), chỉ người ghi thấy. Vy (người đồng nghiệp AI của người ghi trong app Notes) chép lời từng đoạn và cứ 5 phút cập nhật ghi chú nháp: tóm tắt tới giờ, quyết định, việc cần làm (mỗi mục là "Đề xuất", không có việc nào được tạo nếu người ghi không bấm). Bản chép lời trực tiếp chỉ là **bản nháp**, sẽ được thay bằng bản chép lời đầy đủ sau cuộc họp.
3. **Độ trễ mục tiêu** (sẽ đo, chưa hứa): dòng chữ hiện sau lời nói khoảng 30 giây; ghi chú làm mới trong khoảng một phút sau mỗi 5 phút.
4. **Chi phí AI:** mỗi đoạn được kiểm với ngân sách AI **trước khi gọi** (cơ chế vừa làm ở PR #3067). Hết ngân sách hoặc bấm "Dừng AI" thì ghi chú dừng, ghi âm vẫn tiếp tục. Vì chép lời hai lần (nháp trực tiếp rồi bản đầy đủ), một cuộc họp trực tiếp tốn **tới gấp đôi** số phút âm thanh.
5. **Báo cho người trong cuộc họp (đồng ý trong cuộc gọi):** bước xác nhận hiện có của Ludy giữ nguyên. Với bot Zoom thêm: chưa lưu âm thanh nào trước khi thông báo đã hiện trong cuộc gọi bằng cách Zoom cho phép (nếu không xác nhận được cách nào thì không làm); người ghi bấm một nút là dừng và xóa; chủ cuộc họp có thể đuổi app bằng công cụ của Zoom. Thông báo như vậy đã đủ theo luật bảo vệ dữ liệu cá nhân chưa là câu hỏi cho luật sư.
6. **Âm thanh đi đâu:** vẫn mã hóa ngay bằng khóa riêng của từng cuộc họp, giữ 30 ngày rồi xóa khóa (như ADR-0047). Bot Zoom đọc luồng trong một container riêng, chỉ gửi đoạn âm thanh vào Ludy qua một lệnh duy nhất, và chỉ khi người ghi đã bấm cho phép cuộc họp đó.

## Tám câu cần bạn trả lời

Trả lời từng câu một. Mỗi câu có đề xuất của tôi trước.

1. **Làm ghi chú trực tiếp không cần bot (L4a) tiếp theo không?** Đề xuất: **có.** Lý do: không cần hãng nào duyệt, không tốn tiền cho hãng, dùng được cho cả Meet. Nếu không trả lời: L4 vẫn nằm ở Icebox. **Bạn đã trả lời: có (2026-11-13).** L4a được làm, bắt đầu từ #3109.
2. **Bot Zoom (L4b): làm ngay hay chờ khách thí điểm đòi?** Đề xuất: **chờ khách đòi**; nếu làm thì Zoom trước, vì là đường chính thức duy nhất và lấp được chỗ trống của app Zoom trên máy tính.
3. **Bot Meet và bot Teams: xác nhận "không lên kế hoạch"?** Đề xuất: **có.** Meet sắp hết đường chính thức, Teams quá nặng với công ty nhỏ.
4. **Có dùng dịch vụ bot của bên thứ ba (tùy chọn cho Ludy Cloud) không?** Đề xuất: **chưa.** Âm thanh đi qua công ty khác (có thể ra nước ngoài) và Ludy phải phụ thuộc một khoản phí.
5. **Chấp nhận ghi chú trực tiếp tốn tới gấp đôi phút âm thanh, mặc định tắt, bật riêng từng cuộc họp?** Đề xuất: **có.** Nếu không trả lời: không làm L4a. **Bạn đã trả lời: có (2026-11-13):** mặc định tắt, bật riêng từng cuộc họp, chấp nhận tốn tới gấp đôi phút âm thanh.
6. **Ai được cho bot vào họp: chỉ người ghi, từng cuộc một, không tự vào theo lịch?** Đề xuất: **đúng như vậy.**
7. **Chi tiêu và tài khoản Zoom cho Ludy Cloud (chỉ khi câu 2 là làm):** ai mở tài khoản nhà phát triển Zoom, đăng ký app, qua vòng duyệt, và trả credit. Việc này là của bạn (tiền mới). Đề xuất: chờ câu 2.
8. **Hỏi luật sư (#62)** xem thông báo hiện trong cuộc gọi có đủ cho bot không, hay từng người phải đồng ý. Đề xuất: **có**, thêm vào danh sách câu hỏi cho luật sư (mục 7 của kế hoạch) trước khi làm bot.

**Ai làm gì tiếp:** Bạn đã trả lời câu 1 và 5, nên L4a được làm (Meetings PO đã mở #3109 và #3110); các câu 2, 3, 4, 6, 7 và 8 (các bot) vẫn chờ bạn, nên L4b nằm ở Icebox; luật sư nhận câu 8; Platform PO duyệt bảo mật mọi phần chạm vào cổng HTTP, quyền của tiện ích và cơ sở dữ liệu.

## Phần đã làm đầu tiên (#3109): ghi và gửi âm thanh khi đang họp

- Ô tick **"Ghi chú trực tiếp"** nằm ở bước xác nhận trước khi ghi (tiện ích và app), **mặc định tắt**, chọn riêng từng cuộc họp và không đổi được sau khi cuộc họp đã tạo. Cuộc họp không tick thì chạy y như cũ: máy chủ không nhận đoạn âm thanh nào.
- Khi tick, trong lúc ghi, cứ khoảng 15 giây tiện ích hoặc app gửi lên một đoạn âm thanh. Máy chủ **mã hóa ngay từng đoạn bằng khóa riêng của đoạn đó** rồi mới lưu, nên không có byte âm thanh nào nằm ở dạng đọc được. Khóa của mọi đoạn bị xóa cùng lúc với âm thanh của cuộc họp (đến ngày hết hạn, hoặc khi xóa cuộc họp).
- **Bản ghi đầy đủ gửi lúc dừng vẫn y như cũ và là bản chính.** Khi nó đã lên máy chủ thì các đoạn gửi trực tiếp bị xóa, nên âm thanh chỉ giữ một lần. Một đoạn gửi lỗi không bao giờ làm mất bản ghi. Đổi lại, âm thanh được gửi hai lần (khoảng 11 MB một giờ).
- Chưa có AI trong phần này: chép lời và ghi chú trực tiếp là #3110. Tiện ích **không xin thêm quyền nào** của trình duyệt; quyền của mã tiện ích chỉ thêm đúng một lệnh (`meetings.live.chunk`).

## Phần làm thứ hai (#3110): chép lời nháp và ghi chú đang chạy

- **Bản chép lời nháp "Bản nháp trực tiếp"**: trong lúc ghi, Vy (của chính người ghi) chép từng đoạn âm thanh đã gửi lên (phần #3109). Chữ hiện ra trên trang cuộc họp, **chỉ người ghi thấy** (người dự họp, chủ tổ chức, quản trị đều không thấy), và **bị xóa khi bản chép lời đầy đủ sau cuộc họp thay vào**, hoặc khi cuộc họp bị xóa, hoặc sau 30 ngày như các bản nháp khác nếu bản ghi âm cuối không bao giờ đến (#3125).
- **Ghi chú đang chạy**: cứ 5 phút (hoặc khi người ghi bấm "Cập nhật ghi chú ngay") Vy cập nhật ghi chú từ **các dòng mới và ghi chú trước đó thôi**, nên chi phí không tăng theo độ dài cuộc họp; không có dòng mới thì không gọi mô hình và không tốn tiền. Kết quả là bản nháp "Đề xuất" (tóm tắt, quyết định, việc cần làm), đánh dấu là chữ do AI viết; **không có việc nào thành việc của nhóm nếu người ghi không bấm**.
- **Một điểm khác với bản phác trong ADR:** bản phác nói "một lượt chạy nền suốt cuộc họp". Làm vậy thì người ghi chỉ thấy chữ khi cuộc họp đã kết thúc (một lượt chạy của Vy chỉ ghi được kết quả một lần ở cuối, và bị cấm ghi vào bảng của cuộc họp). Nên làm **mỗi cửa sổ một hoặc hai đoạn (15 đến 30 giây) một lượt chạy nhỏ**: vẫn đúng ý (Vy của người ghi, mỗi lúc một lượt, không cắt ngang việc chép lời hay tóm tắt sau cuộc họp, một công tắc cho cả tính năng), chỉ khác cách chia nhỏ.
- **Hết ngân sách AI hoặc bấm "Dừng AI"**: ghi chú dừng, hiện "Chờ ngân sách AI" hoặc "AI đang tạm dừng", kèm "Việc ghi âm vẫn tiếp tục". **Không có AI**: không làm gì cả, trang nói rõ vì sao trống. Ghi âm và bản ghi đầy đủ không bao giờ bị ảnh hưởng.
- **Chưa đo, chưa hứa**: độ trễ mục tiêu (dòng chữ chậm khoảng 30 giây so với lời nói) chưa được kiểm trên nhà cung cấp thật; sẽ đo và báo trên #3110.
- **Chỉ chạy khi trang đang mở**: trang cuộc họp của người ghi là thứ kích hoạt từng lượt, nên ghi chú trực tiếp chỉ chạy khi người ghi còn mở trang này (trang có ghi rõ). Đóng trang thì không có lượt mới; việc ghi âm và gửi âm thanh vẫn tiếp tục và bản chép lời sau cuộc họp không đổi. Mỗi lúc chỉ một lượt cho mỗi cuộc họp, mỗi đoạn được kiểm chi phí trước khi gọi, không có đoạn mới thì không chạy, hết ghi âm hoặc quá 4 giờ 15 phút thì dừng.

## Phần làm thứ ba (#3126): ghép bản ghi từ các đoạn khi bản đầy đủ không bao giờ đến

- **Khi nào cần:** tab bị đóng, trình duyệt sập hoặc lần tải lên cuối bị mất hẳn. Khi đó các đoạn gửi trong lúc họp là âm thanh duy nhất, và trước đây chúng bị xóa khóa vào ngày hết hạn âm thanh mà chưa bao giờ nghe lại được.
- **Người ghi tự bấm, không có việc chạy nền:** nút "Ghép bản ghi từ các đoạn trực tiếp" hiện trong khung ghi chú trực tiếp, **chỉ với người ghi**, và chỉ khi đã quá thời hạn tối đa của một cuộc ghi (4 giờ 15 phút) mà còn đoạn và chưa có bản ghi đầy đủ. Hệ thống làm trong phiên của chính người ghi, như khi nghe lại; **không có việc nền của hệ thống đọc âm thanh** (ADR-0047 và 0049 không cho), và **không dùng AI nên không tính vào ngân sách AI**, tắt AI vẫn ghép được.
- **Cách ghép:** các đoạn là các lát liên tiếp của một luồng ghi, nên ghép chỉ là nối các byte theo thứ tự. Từng đoạn được giải mã trong bộ nhớ rồi mã hóa ngay bằng **một khóa âm thanh mới**, nên kho chỉ giữ dữ liệu đã mã hóa. Khung xử lý media đo độ dài thật của bản ghép như với bản tải lên.
- **Thiếu đoạn:** báo cho người ghi ("Thiếu N đoạn") và vẫn ghép phần còn lại; bản ghi bị đứt quãng ở chỗ đó. Thiếu **đoạn đầu** (giữ phần đầu của tệp) thì không ghép được và khung nói rõ lý do.
- **Bản đầy đủ đến muộn:** bản nào đến trước thì được giữ. Nếu bản đầy đủ đến sau khi đã ghép thì bị từ chối (khung báo trước điều này); nếu đến trước thì không còn đoạn nào để ghép. Hai việc cùng lúc được xếp hàng, chỉ một bản thắng. Việc cho bản đến muộn thay bản ghép là đề xuất riêng (P3).
- **Không đổi:** chép lời cả cuộc vẫn chỉ chạy khi người ghi bấm; xóa khóa khi hết hạn, xóa cuộc họp và xóa tổ chức vẫn như cũ.
