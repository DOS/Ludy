# Ghi chú cuộc họp bằng AI: tóm tắt cho chủ sở hữu

> Tóm tắt tiếng Việt của [meetings.md](meetings.md) và [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md) (epic [#932](https://github.com/DOS/Ludy/issues/932), ngày 2026-11-03, đã sửa cùng ngày theo ý JOY về tiện ích trình duyệt và video). Bản tiếng Anh là bản chuẩn. **JOY đã duyệt kế hoạch ngày 2026-11-04 ("Đồng ý"): các câu 1 đến 6 theo đúng đề xuất, câu về video đã quyết cùng ngày.** **Cập nhật ngày 2026-11-20 UTC / 2026-11-21 +07:00:** [ADR-0055](../adr/0055-three-capture-paths-one-meeting.md) (Đã duyệt) đảo lại điểm "không làm app máy tính": làm xong lát 1 ([#4123](https://github.com/DOS/Ludy/issues/4123), chống ghi trùng trên các đường đang có) trước, sau đó mới làm khung Electron `Ludy Desktop` do nhóm Platform sở hữu để ghi cuộc họp (Windows trước rồi macOS, lát 3 chờ câu trả lời luật sư `#2585` / `#62`); chưa mua tài khoản ký phần mềm hay làm bot vội. Chưa xây gì, chưa tốn tiền; các issue xây đã được mở (xem bản tiếng Anh, mục 15). Bước chép lời và bước tóm tắt còn chờ ADR-0049 (cơ chế "Vy của từng người", PR [#2572](https://github.com/DOS/Ludy/pull/2572)) được PO Nền tảng chấp nhận. Theo lời JOY: làm gọn, tính năng lõi trước, AI làm việc ngay trong luồng.

## Người dùng được gì

Chủ một công ty một người hoặc một nhóm nhỏ họp hằng tuần: với nhân viên, với khách chốt báo giá, với nhà cung cấp. Hôm nay những gì đã hứa thường bị quên. Sau lát cắt đầu tiên, người đó:

1. ghi lại cuộc họp theo một trong ba cách (xem mục dưới);
2. xác nhận mọi người trong cuộc họp đã được báo là đang ghi;
3. vài phút sau có **bản chép lời** (toàn bộ lời nói thành chữ, tiếng Việt trước, có mốc thời gian, có tách người nói khi nhà cung cấp hỗ trợ), một **tóm tắt** ngắn, các **quyết định** đã chốt và các **việc cần làm** (ai làm, hạn khi nào). Lúc đầu chỉ người ghi thấy; người ghi xem lại, sửa nếu cần, rồi bấm một nút để chia sẻ cho người dự họp;
4. biến việc cần làm thành việc của nhóm bằng một cú bấm mỗi việc, hoặc một cú bấm cho tất cả các việc "sạch" (đã qua kiểm tra tự động);
5. giữ cả video nếu tích ô "Ghi cả video" cho cuộc họp đó (mặc định chỉ ghi âm thanh);
6. yên tâm là âm thanh tự xóa sau 30 ngày kể từ khi có bản chép lời, video (nếu giữ) sau 7 ngày, bản chép lời sau thời hạn tổ chức chọn. Nếu không bao giờ có bản chép lời (tắt AI, hết ngân sách), thời hạn tính từ lúc ghi, nên âm thanh vẫn tự xóa sau 30 ngày kể từ cuộc họp.

## Ba cách ghi cuộc họp

- **(a) Tiện ích Ludy cho trình duyệt** (cách chính cho họp trực tuyến): một "tiện ích" (extension, phần mềm nhỏ cài vào Chrome hoặc Edge). Khi người dùng bấm nút trên thẻ đang họp, tiện ích ghi âm thanh của thẻ đó, cộng giọng của chính người dùng từ micro, và ghi cả hình nếu tích chọn. Dùng được với Google Meet, và với Teams, Zoom khi mở trên trình duyệt. **Không cần bot** (tài khoản máy tự vào họp) và **không cần cài ứng dụng máy tính** để dùng tiện ích (ghi ứng dụng cài trên máy tính sẽ có sau lát 1 qua `Ludy Desktop` theo [ADR-0055](../adr/0055-three-capture-paths-one-meeting.md)). Luôn hiện dấu đang ghi và bắt xác nhận đồng ý trước khi ghi.
- **(b) Ghi bằng micro trong ứng dụng Ludy** cho cuộc họp trực tiếp trong phòng, trên máy tính hoặc điện thoại, không cần tiện ích.
- **(c) Tải lên file ghi âm hoặc ghi hình** có sẵn.

**Giới hạn, nói thẳng:**
- Ứng dụng Zoom và Teams cài trên máy tính thì tiện ích không ghi được; hiện người dùng tải lên bản ghi mà các ứng dụng đó tạo ra, cho tới khi `Ludy Desktop` hoàn thành sau lát 1 (#4123, ADR-0055).
- Safari và Firefox chỉ ghi được bằng micro (cách b).
- Tiện ích phải lên Chrome Web Store (cửa hàng tiện ích của Google). Ludy tự chịu trách nhiệm duyệt, quyền truy cập, cập nhật và an toàn của tiện ích. JOY cần mở tài khoản nhà phát triển trên cửa hàng đó.

## Tiện ích Ludy dùng chung cho các ứng dụng

Theo lời JOY: "nên xài extension Ludy đi, extension còn có tác dụng cho App Engage nữa". Vậy đây là **một tiện ích Ludy chung**, ghi cuộc họp là tính năng đầu tiên. Phần khung gồm: đăng nhập vào tổ chức, chọn tổ chức (nếu thuộc nhiều tổ chức), chỉ hiện tính năng khi ứng dụng tương ứng đang bật trong tổ chức, và mỗi tính năng chỉ xin quyền trình duyệt khi người dùng bật nó.

Khung cũng có sẵn một đường chung "gửi trang đang xem vào Ludy": chỉ khi người dùng bấm, lấy địa chỉ, tiêu đề và đoạn chữ đang chọn của trang trước mặt, gửi vào đúng một lệnh của Ludy dưới tên người dùng và tổ chức của họ, có kiểm tra quyền và ghi nhật ký. **Ý tưởng cho sau, không phải cam kết**: Ludy Engage có thể dùng để đưa một khách tiềm năng hoặc một cuộc trò chuyện từ trang web vào Hộp thư. Việc đó do nhóm Engage lên kế hoạch; kế hoạch này không xây tính năng Engage nào.

**An toàn của tiện ích:** xin ít quyền nhất có thể (bản `0.3.0`, `#9428`, ADR-0047 điểm 10 sửa đổi ngày 2026-12-16): mặc định chỉ giữ `storage`, `identity` và quyền máy chủ `https://api.ludy.vn/*`; khi người dùng tự bấm bật ghi cuộc họp mới xin `tabCapture`, `offscreen`, `activeTab`, `scripting` và đúng 4 nguồn cuộc họp cố định (`https://meet.google.com/*`, `https://*.zoom.us/*`, `https://teams.microsoft.com/*`, `https://teams.live.com/*`), và trả lại ngay khi tắt (chỉ giữ `activeTab` và `scripting` nếu Cắt trang web của Ghi chú vẫn đang bật; quyền micro xin riêng ở thẻ trình duyệt do trình duyệt quản lý). Ở nền chỉ kiểm tra URL tab đang mở trên đúng 4 nguồn này để hiện chấm xanh `●` (không đọc DOM ở nền, không ghi nhật ký hay lưu URL/tiêu đề xem trước, không tự động gọi AI vì Vy là giao diện hỏi đáp và giao việc duy nhất trong Ludy); khi mở cửa sổ tiện ích trên đúng tab cuộc họp hợp lệ, `activeTab` có thể đọc tiêu đề thẻ trình duyệt tại chỗ và khi có thêm `scripting` cùng 4 quyền trang họp mới chạy lọc cục bộ trên trang để trả về tối đa một tiêu đề phòng họp dạng chữ thuần tối đa 200 ký tự (loại bỏ chat, hộp thoại, danh sách người dự, điều hướng và biểu mẫu khỏi kết quả trả về; chỉ tên cuộc họp bạn giữ lại khi bấm bắt đầu ghi mới được lưu cục bộ cho bản ghi/lịch sử gần đây và gửi về Ludy); không biết mật khẩu hay phiên đăng nhập của người dùng, chỉ giữ một "mã truy cập" (token) riêng, gắn với đúng một người và một tổ chức, chỉ làm được đúng những việc của tính năng đã bật, hết hạn sau 90 ngày, thu hồi được bằng một cú bấm và tự mất hiệu lực khi người đó bị xóa khỏi tổ chức.

## Lát cắt đầu tiên làm gì

- **Vy làm việc ngay trên màn hình cuộc họp**: chép lời, tóm tắt, liệt kê quyết định, soạn việc cần làm. Mỗi việc có đường dẫn tới đúng đoạn trong bản chép lời để kiểm tra trong một cú bấm.
- **Kết quả của Vy về tay người ghi trước**: Vy làm việc với tư cách "Vy của người ghi", nên bản chép lời, tóm tắt và việc cần làm nằm trong phần riêng của người ghi, chưa ai khác thấy. Người ghi bấm "Chia sẻ với người dự họp" thì người dự họp mới thấy. Không có gì Vy viết ra tự đến tay người khác. Kết quả không được chia sẻ sẽ tự xóa sau 30 ngày.
- **Mọi thứ AI viết đều là "Đề xuất"**: AI không tự tạo việc. Mã máy kiểm tra trước (số liệu trong tóm tắt phải có trong bản chép lời, ngày hạn do máy tính tính, người được giao phải là người dự họp). Người dùng bấm duyệt.
- **Ai đó nói trong cuộc họp kiểu "Vy, chuyển tiền cho..."** cũng chỉ thành một đề xuất bị đánh dấu nghi vấn, không có gì tự chạy.
- **Tắt AI vẫn dùng được**: vẫn ghi, nghe lại, gõ ghi chú, tạo việc bằng tay.
- **Chi phí AI** đi qua đồng hồ đo ngân sách AI hiện có, cộng thêm phần đo theo số phút ghi âm. Video chỉ tốn chỗ lưu, không tốn AI, vì chỉ phần âm thanh được chép lời. Hết ngân sách thì cuộc họp chờ, không mất gì. Nút "Dừng AI" có sẵn cũng dừng được phần này.
- Nằm trong ứng dụng **Ludy Notes** (ứng dụng của Vy), thành một thẻ "Cuộc họp".

## An toàn dữ liệu, nói đơn giản

- **Ai đọc được cuộc họp**: người ghi và các thành viên được ghi là người dự họp. Người ghi có thể chia sẻ cho cả tổ chức. Chủ và quản trị viên thấy là có cuộc họp (ngày, độ dài, ai ghi), có quyền xóa, nhưng không đọc nội dung nếu không được chia sẻ. Các AI agent của tổ chức không đọc gì.
- **Vy của ai thì chỉ thấy cái người đó thấy**, đúng quyết định của JOY ngày 2026-11-03 (#1677). Cơ chế chung cho việc này đang được viết thành ADR-0049 (PR [#2572](https://github.com/DOS/Ludy/pull/2572), "ADR" là bản ghi quyết định kỹ thuật), dùng chung cho Notes, Cuộc họp và Dự án; PO Nền tảng đã chốt cách Cuộc họp dùng nó như mô tả ở trên.
- **Âm thanh và video được mã hóa** (biến thành dữ liệu không đọc được nếu không có khóa), mỗi cuộc họp một khóa cho âm thanh và một khóa riêng cho video. **Xóa bằng cách hủy khóa**: khi hết hạn hoặc khi xóa, Ludy hủy khóa, thế là mọi bản sao (cả bản cũ trong kho lưu trữ và bản sao lưu) không ai mở được nữa. Lý do: kho lưu trữ file giữ cả các phiên bản cũ và Ludy không có quyền xóa chúng.
- **Video chỉ được giữ khi tích ô "Ghi cả video"** (có trong tiện ích và trong phần ghi của ứng dụng, chọn cho từng cuộc họp); không tích thì phần hình bị bỏ ngay, không lưu.
- **File chỉ được mở trong một "hộp cách ly" riêng** (một container mới, không có mạng, không có mật khẩu nào), nơi cũng tách âm thanh ra khỏi video để chép lời.
- **Nhà cung cấp chép lời** thay được. Người tự cài Ludy có thể dùng mô hình chép lời chạy trên máy của mình (họ mô hình Whisper), để âm thanh không ra khỏi máy.
- **Danh sách tên gửi kèm âm thanh** (JOY quyết định 2026-11-16, #3499, sửa điểm 5 của ADR-0047): để bản chép lời viết đúng tên người, tên khách hàng, Ludy gửi cho nhà cung cấp chép lời, cùng với âm thanh, một danh sách tên ngắn: tên người ghi và người dự họp (tên hiển thị, không bao giờ là email), khách hàng gắn với cuộc họp và những người của khách hàng đó. **Không bao giờ** gửi khách hàng khác, số điện thoại, email, mã số thuế, địa chỉ hay số tiền. Danh sách bị giới hạn (tối đa 50 tên, mỗi tên 40 ký tự, khoảng 1.000 ký tự) và được làm sạch bằng mã máy trước khi gửi; một ô tên chứa số điện thoại hay email thì bị bỏ. Danh sách chỉ được gửi như dữ liệu để chép đúng tên, không bao giờ là lệnh. Không có tên nào để gửi thì yêu cầu giữ nguyên như trước. Chưa có danh sách sản phẩm trong Ludy nên chưa có tên sản phẩm.
- **Vy gợi ý tên người nói** (#3502): khi tóm tắt, Vy biết tên hiển thị của người ghi và người dự họp, và có thể đoán "Người nói 2" là ai trong số họ, kèm giây của dòng làm căn cứ. Mã máy chỉ giữ gợi ý khi nhãn có thật trong bản ghi, tên đúng là một người dự họp và dòng đó đúng do người nói ấy nói. Người ghi thấy gợi ý và bấm "Đặt tên" thì các dòng nháp của người nói đó mang tên người dự họp; Vy không tự đổi tên ai, dòng đã chia sẻ không bị đổi, và tắt AI thì không có gì thay đổi.
- **Chuỗi cuộc họp và việc còn dở** (#3542): hai cuộc họp thuộc một chuỗi khi cùng một sự kiện lịch lặp lại (Google hoặc Outlook; Ludy chỉ giữ một mã băm của mã sự kiện lặp, không giữ mã gốc), hoặc khi người ghi bấm "Buổi này nối tiếp buổi trước" cho một cuộc họp họ đã ghi; Ludy không đoán theo tên cuộc họp. Trang cuộc họp sau có khối "Việc còn dở từ buổi trước": các việc đã chia sẻ của buổi trước mà chưa xong, việc đã nhận thì kèm trạng thái và hạn của việc, việc chưa ai nhận ghi "Chưa giao". Người ghi bấm một lần để đưa việc vào ghi chú của mình. Ai không đọc được buổi trước thì không thấy gì của nó, kể cả tên. Không cần AI. Khoảng 30 phút trước buổi họp tiếp theo của chuỗi (sự kiện lặp có trong lịch của chính bạn), mỗi người còn việc dở từ buổi trước nhận một thông báo trong Ludy, chỉ nói bạn còn bao nhiêu việc và mở được buổi trước, không có tên việc. Người không được mời, không đọc được buổi trước, có việc đã xong hoặc đã chuyển cho người khác thì không nhận; ai tắt loại thông báo này cũng không nhận. Không gửi email hay Zalo, không có màn hình cho quản lý, không xếp hạng.
- **Mẫu biên bản do tổ chức tự viết** (#3578, phần 1 đến 3): chủ sở hữu hoặc quản trị viên viết mẫu (một cái tên và 1 đến 8 mục, mỗi mục có tiêu đề và gợi ý cho Vy); mọi thành viên đọc được các mẫu đang dùng; mẫu chỉ được lưu trữ, không xóa và không khôi phục. Khi người ghi chọn một mẫu, cuộc họp giữ bản sao riêng của các mục, nên sửa hay lưu trữ mẫu sau này không làm đổi biên bản đã chốt. Vy điền các mục theo bản sao đó (phần 2). Phần 3 là thẻ viết mẫu trong Cài đặt (có dòng "Không ghi tên người hay thông tin cá nhân vào mẫu"), ô chọn mẫu ở trang cuộc họp và trang biên bản; tiêu đề mục luôn hiện như chữ thường, không bao giờ là mã HTML hay định dạng.
- **Vy chuẩn bị cho buổi họp** (#3543): trên trang một cuộc họp thuộc chuỗi, và trên thẻ của một sự kiện lịch sắp tới (mở khi bấm, nên xem danh sách trong ngày không đọc gì), có khối "Chuẩn bị cho buổi họp": những gì đã chốt ở buổi trước (chỉ khi bạn đọc được buổi đó; không đọc được thì không thấy gì, kể cả tên, và không có khối này), việc còn dở của chuỗi, và các cơ hội đang mở của khách gắn với cuộc họp (hoặc với buổi trước) kèm giai đoạn. Mỗi mục có số và đường dẫn tới nơi nó đến; cơ hội mở danh sách cơ hội, khách mở danh bạ. Không có gì để nói thì không có khối. Bấm "Nhờ Vy viết vài câu tóm tắt" thì Vy của chính bạn viết hai hoặc ba câu chỉ từ các mục đã đánh số, mỗi câu ghi mục nó dựa vào; câu nào có con số, số tiền hoặc ngày mà mục được dẫn không ghi, hoặc có đường dẫn lạ, bị bỏ. Câu của Vy chỉ mình bạn thấy và không được lưu; tốn một lượt gọi AI tính vào ngân sách. Tắt AI thì danh sách mục vẫn đủ và không có nút của Vy.

## Luật dữ liệu cá nhân

Luật Bảo vệ dữ liệu cá nhân 91/2025 và Nghị định 356/2025 (thay Nghị định 13/2023). Phần này mới đọc qua bình luận, **luật sư (#62) phải xác nhận**.

- Tổ chức ghi chịu trách nhiệm báo cho mọi người có giọng nói trong bản ghi: nhân viên, khách, nhà cung cấp, người họp từ xa. Với tiện ích không có bot báo trong cuộc gọi, nên lời báo của người ghi là lời báo duy nhất. Im lặng không phải là đồng ý, và người ta có quyền rút lại.
- Ludy bắt buộc bước xác nhận trước khi nhận âm thanh, và lưu lại: ai xác nhận, lúc nào, báo bằng cách nào. Màn hình có sẵn một câu thông báo để đọc to.
- Không lưu "dấu vân giọng nói" và không nhận diện người nói giữa các cuộc họp, vì giọng nói dùng để nhận diện có thể là dữ liệu sinh trắc học, loại nhạy cảm.

## JOY đã quyết (2026-11-04)

JOY trả lời "Đồng ý" ngày 2026-11-04, nên cả sáu câu dưới đây theo đúng đề xuất.

| # | Quyết định | Đã chốt (theo đề xuất) |
|---|---|---|
| 1 | Khi nào xây lát cắt đầu tiên? | Các bước M1 đến M11 trong mốc M3 (thí điểm có trả phí), độ ưu tiên P2, sau các việc P0 và P1 của M3; phần còn lại để sau (Icebox) |
| 2 | Ai đọc được một cuộc họp? | Người ghi và thành viên dự họp; có thể chia sẻ cho cả tổ chức; chủ và quản trị viên được xóa, không được đọc nếu không chia sẻ |
| 3 | Giữ âm thanh, video và bản chép lời bao lâu mặc định? | Âm thanh 30 ngày sau khi có bản chép lời; video (nếu giữ) 7 ngày, hoặc 30 ngày; bản chép lời và tóm tắt 12 tháng; tổ chức đổi được |
| 4 | Bước xác nhận đồng ý chặt đến đâu? | Bắt buộc tích xác nhận, chọn cách đã báo, có câu đọc to; chưa cần từng người ký |
| 5 | Trên Ludy Cloud, âm thanh gửi đi chép lời ở đâu? | Một mô hình họ Whisper chạy tại Việt Nam, không lưu lại âm thanh, chọn trong phần riêng của Ludy Cloud; chưa chọn thì tắt tính năng trên Cloud |
| 6 | Đặt ở đâu trong ứng dụng? | Thẻ "Cuộc họp" trong Ludy Notes, do Vy làm |

Đã quyết: **video** (JOY, 2026-11-04: "Có option cho cái extension là được mà? mặc định voice only, có thêm nút check record video thôi"): mặc định chỉ ghi âm thanh; có ô "Ghi cả video" trong tiện ích và trong phần ghi của ứng dụng, chọn cho từng cuộc họp; video giữ lại có khóa riêng; chép lời luôn dùng âm thanh.

## Việc chỉ người làm được

- **JOY**: mở tài khoản nhà phát triển Chrome Web Store, điền trang giới thiệu và câu hỏi quyền riêng tư của cửa hàng, bấm phát hành mỗi bản mà hệ thống tự động đã đóng gói. Không agent nào giữ tài khoản này.
- **Luật sư (#62)**: các câu hỏi về đồng ý ghi âm, giọng nói có phải dữ liệu sinh trắc học không, gửi âm thanh ra nước ngoài.
- **JOY hoặc người JOY nhờ**: ghi 5 đến 10 cuộc họp mẫu theo kịch bản, có giấy đồng ý của từng giọng nói, để đo độ chính xác của bản chép lời. Âm thanh để ngoài kho mã công khai.

## Các bước xây (mỗi bước một issue, một PR)

1. Bài kiểm thử an toàn trước: chứng minh người không được đọc thì không đọc được (#2575).
2. Cuộc họp, âm thanh và video: tải lên, xác nhận đồng ý, mã hóa, nghe và xem lại, xóa bằng hủy khóa (#2576).
3. Hộp cách ly xử lý âm thanh và video (#2577).
4. Chép lời bằng Vy của người ghi (kết quả chỉ người ghi thấy), đo ngân sách theo phút, nút dừng AI, đo độ chính xác (#2578).
5. Thời hạn lưu giữ và hủy khóa tự động, xóa khi đóng tổ chức (#2579).
6. Tóm tắt, quyết định, việc cần làm; nút chia sẻ cho người dự họp; việc cần làm thành việc của nhóm (#2580).
7. Ghi bằng micro ngay trong ứng dụng (#2581).
8. Mã truy cập (token) riêng cho tiện ích, thu hồi được (#2582).
9. Tiện ích Ludy với khung chung và tính năng ghi cuộc họp (#2583).
10. Việc của JOY: tài khoản Chrome Web Store (#2584).
11. Việc của người: luật sư, cuộc họp mẫu (#2585).

## Để sau, và không làm

- **Để sau** (issue #2587, #2589, #2590, #2592 trong Icebox, #2594 trước khi mở đăng ký công khai, và [ADR-0055](../adr/0055-three-capture-paths-one-meeting.md) đã duyệt ngày 2026-11-20 UTC / 2026-11-21 +07:00): gắn cuộc họp với khách hàng, cơ hội bán hàng, lịch hẹn; tìm kiếm trong các cuộc họp; Vy soạn email sau họp (người bấm gửi); bot tự vào Meet, Zoom, Teams và ghi chú trực tiếp (ADR-0052 L4b, các câu hỏi 2, 3, 4, 6, 7, 8 vẫn giữ mở và chưa làm vội); tìm dữ liệu cá nhân trong bản chép lời khi có yêu cầu xóa; ghi âm bằng ứng dụng điện thoại; đưa tiện ích lên cửa hàng của Edge nếu cần; ứng dụng máy tính `Ludy Desktop` (khung Electron thuộc nhóm Platform `line:platform`, ghi cuộc họp trên Windows trước rồi macOS, làm sau lát 1 `#4123` và lát 3 chờ câu trả lời luật sư `#2585` / `#62`, chưa mua tài khoản ký phần mềm vội).
- **Không làm**: nhận diện giọng nói giữa các cuộc họp; ghi mà không báo trước; mô-đun chat kiểu Slack/Lark (chỉ ghi chú trong ADR-0055, ngoài kế hoạch hiện tại cho tới khi có quyết định và ADR riêng).

## Tình trạng ngày 2026-11-12

Mảng Ghi chú cuộc họp tạm dừng ngày 2026-11-12 (chủ sở hữu chuyển sang máy mới). Không còn phiên làm việc nào chạy, không còn PR (gói thay đổi mã) nào đang mở.

- **Đã xong và đã gộp vào mã:** ghi âm và ghi hình, hộp cát xử lý tệp (crove-media), tự xóa theo thời hạn, tóm tắt cùng quyết định và việc cần làm, ghi trong ứng dụng, tiện ích Chrome (có biểu tượng, tiếng Anh, quy trình đóng gói), liên kết cuộc họp với khách hàng và cơ hội bán hàng (L1), thư cảm ơn sau cuộc họp (L3), tìm dữ liệu cá nhân trong bản chép lời (L5), xóa bản sao trong thư khi xóa cuộc họp (#3016), tên tính năng AI trên trang sử dụng (#3017). Mã chép lời cũng đã gộp nhưng chưa đo độ chính xác.
- **Đang chạy ở máy chủ thử nghiệm:** bản v0.3.1 (2026-11-11), đã có phần tóm tắt nhưng chưa bật; các phần sau đó sẽ lên ở bản phát hành tiếp theo.
- **Chờ chủ sở hữu:** duyệt bật tóm tắt trong phiên "0: Điều phối"; tải tiện ích lên Chrome Web Store và gửi mã tiện ích (#2584, #3010); bản ghi mẫu có đồng ý, câu trả lời của luật sư và khóa nhà cung cấp chép lời (#2585, #2578); luật sư xem trang quyền riêng tư (#328).
- **Để sau:** tìm kiếm trên nhiều cuộc họp (L2), bot tham gia cuộc họp (L4).

