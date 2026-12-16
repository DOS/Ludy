// SPDX-License-Identifier: AGPL-3.0-only
// Chính sách quyền riêng tư, tiếng Việt (bản mặc định). Mỗi câu phải đúng với những gì code và ADR đã chấp nhận làm hôm nay;
// xem privacy.ts. Phiên bản và ngày nằm ở content/site.ts.
import type { PrivacyCopy } from './privacy';
import { N } from './roster';
import { PRIVACY_OPERATOR } from './site';

export const privacyVi: PrivacyCopy = {
  meta: {
    title: 'Chính sách quyền riêng tư | Ludy',
    description:
      'Ludy ghi, lưu, cho ai đọc và giữ bao lâu dữ liệu cuộc họp khi bạn dùng tiện ích Ludy cho trình duyệt, và cách Ludy Cloud xử lý dữ liệu tài khoản và sổ sách. Không bán dữ liệu, không quảng cáo, không theo dõi.',
  },
  ogTitle: 'Chính sách quyền riêng tư',
  crumbLabel: 'Đường dẫn trang',
  title: 'Chính sách quyền riêng tư',
  lead: 'Trang này nói rõ Ludy xử lý dữ liệu thế nào khi bạn dùng tiện ích Ludy cho trình duyệt và khi bạn dùng Ludy Cloud. Phần về tiện ích đi trước, vì đó là phần cần đọc trước khi bạn bấm ghi.',
  versionLine: 'Phiên bản 1.8, có hiệu lực từ 16/12/2026.',
  reviewNotice: 'Chính sách này đang được rà soát và có thể được cập nhật.',
  contentsTitle: 'Nội dung',
  sections: [
    {
      id: 'summary',
      title: 'Tóm tắt',
      blocks: [
        {
          kind: 'list',
          items: [
            'Tiện ích chỉ ghi khi bạn bấm "Bắt đầu ghi" trên tab họp, sau khi bạn xác nhận rằng mọi người tham gia đã được báo và đồng ý.',
            'Bản ghi đi tới Ludy Cloud (đăng nhập tại app.ludy.vn, gọi API tới api.ludy.vn, và tải tệp phương tiện lên địa chỉ kho lưu trữ được máy chủ cấp phép khi bật lưu trữ trực tiếp).',
            'Âm thanh và video của mỗi cuộc họp được lưu mã hóa bằng khóa riêng. Hết thời hạn giữ, khóa bị hủy và bản ghi không còn đọc được; phần văn bản bị xóa theo thời hạn của nó.',
            'Ludy không bán dữ liệu, không chạy quảng cáo, không theo dõi bạn, và không dùng dữ liệu để đánh giá tín dụng hay cho vay.',
            'Bạn có thể thu hồi tiện ích bất cứ lúc nào trong Ludy, ở mục thiết bị đã kết nối.',
          ],
        },
        {
          kind: 'p',
          text: `Ludy là phần mềm mã nguồn mở. Ludy Cloud (app.ludy.vn) do ${PRIVACY_OPERATOR} vận hành. Ludy cũng chạy được trên máy chủ riêng của một công ty. Tổ chức ghi cuộc họp là bên quyết định việc ghi và phải báo cho người tham gia; trên Ludy Cloud, Ludy xử lý dữ liệu đó theo chỉ dẫn của tổ chức. Công ty chạy Ludy trên máy chủ riêng tự chịu trách nhiệm về dữ liệu trên máy chủ đó. Trang này mô tả tiện ích và Ludy Cloud, không thay chính sách của công ty ấy.`,
        },
      ],
    },
    {
      id: 'extension',
      title: 'Tiện ích Ludy cho trình duyệt',
      blocks: [
        {
          kind: 'p',
          text: 'Tiện ích Ludy (Chrome và Edge) giúp bạn đưa công việc từ tab trình duyệt đang mở vào không gian Ludy của mình: mục đích chính là ghi âm thanh của cuộc họp đang mở cùng micro của bạn (và video chỉ khi bạn tick chọn) rồi tải lên thành một cuộc họp sau khi dừng; ngoài ra, khi không gian dùng mục Ghi chú và bạn tự bật, tiện ích có thêm Lưu nhanh và Cắt trang web (Web Clipper) theo từng lần bấm nút để lưu ghi chú hoặc việc cần làm. Bản ghi cuộc họp chứa giọng nói của người tham gia, và khuôn mặt của họ nếu bạn ghi cả video. Đó là dữ liệu cá nhân.',
        },
        {
          kind: 'table',
          caption: 'Tiện ích xử lý những gì',
          head: ['Dữ liệu', 'Khi nào', 'Dùng để làm gì'],
          rows: [
            ['Âm thanh của tab họp và của micro bạn', 'Chỉ sau khi bạn xác nhận và bấm "Bắt đầu ghi"', 'Tạo bản ghi cuộc họp trong Ludy'],
            ['Video của tab họp', 'Chỉ khi bạn tick "Ghi cả video" cho cuộc họp đó', 'Xem lại phần chia sẻ màn hình'],
            ['Tên cuộc họp, cách đã báo cho người tham gia, xác nhận của bạn', 'Trước khi ghi', 'Lưu bằng chứng đã báo, cùng với cuộc họp'],
            ['Mã đăng nhập của tiện ích', 'Sau khi bạn đăng nhập Ludy và cho phép tiện ích', 'Để Ludy biết tiện ích làm việc cho bạn, trong một tổ chức'],
            ['Tên thiết bị, ví dụ "Tiện ích Ludy, Chrome trên Windows"', 'Khi bạn kết nối tiện ích', 'Để bạn thấy và thu hồi thiết bị trong Ludy. Chỉ gồm trình duyệt và hệ điều hành, không có địa chỉ mạng hay số sê-ri'],
            ['Địa chỉ Ludy và các tính năng bạn đã bật', 'Khi bạn cài đặt tiện ích', 'Lưu trong bộ nhớ riêng của tiện ích trên máy bạn'],
            ['Các cuộc họp sắp tới trong lịch của bạn (tên, giờ, nơi họp; tối đa 5 cuộc trong 30 phút tới)', 'Chỉ khi bạn bật đọc lịch trong Ludy và cho phép thêm một lần ở bước đăng nhập tiện ích', 'Để hiện thẻ "Sắp họp" và điền sẵn tên cuộc họp khi bạn bấm "Ghi cuộc họp này". Tiện ích chỉ hiển thị danh sách này, không lưu'],
            ['Âm thanh gửi đi trong lúc ghi', 'Chỉ khi bạn tick "Ghi chú trực tiếp" cho cuộc họp đó', `Để ${N.gm} ghi chú ngay trong cuộc họp: các mẩu âm thanh được gửi tới địa chỉ Ludy của bạn khi đang ghi, không đợi tới lúc dừng; có thể tốn thêm phút phiên âm`],
            ['Địa chỉ của tab https đang mở (chỉ nguồn https và đường dẫn, đã bỏ tham số truy vấn và đoạn neo)', 'Chỉ khi bạn bật "Ghi cuộc họp" và bấm "Bắt đầu ghi"', 'Gửi một lần từ tab https bạn đang mở lúc bấm "Bắt đầu ghi" tới máy chủ Ludy trước khi kiểm tra xem có khớp một cuộc gọi được nhận diện hay không, để phát hiện phiên ghi trùng; máy chủ không lưu lại địa chỉ này'],
            ['Địa chỉ URL của tab họp đang mở (chỉ trên 4 nguồn cố định Google Meet, Zoom Web và Microsoft Teams) và tiêu đề phòng họp dạng chữ thuần (tối đa 200 ký tự, lọc bỏ khung chat, hộp thoại, danh sách người dự, điều hướng và biểu mẫu khỏi kết quả, không trả về HTML)', 'Chỉ khi bạn bật "Ghi cuộc họp": kiểm tra URL tab họp và đọc tiêu đề thẻ trình duyệt tại chỗ qua activeTab khi bạn mở cửa sổ tiện ích; khi bạn tự bấm cấp thêm 4 quyền trang họp và scripting thì ở nền chỉ kiểm tra URL tab để hiện chấm xanh (●) lúc chưa ghi và khi mở cửa sổ tiện ích trên tab họp hợp lệ sẽ lọc lấy tiêu đề phòng họp cục bộ (không bao giờ tự gọi AI hay tự bắt đầu ghi)', 'Giúp bạn nhận biết đang ở trong cuộc gọi hỗ trợ ghi âm và điền sẵn tên phòng họp khi mở tiện ích. Địa chỉ URL tab và tiêu đề xem trước không bao giờ bị ghi nhật ký hay lưu trữ; chỉ khi bạn xác nhận đồng ý và bấm "Bắt đầu ghi", tên cuộc họp bạn chọn mới được lưu tạm trong bộ nhớ tiện ích cho bản ghi đó (và danh sách tối đa 5 cuộc họp gần đây trong 7 ngày, xóa khi đăng xuất) rồi gửi tới Ludy'],
            ['Tiêu đề trang web, địa chỉ http hoặc https, và đoạn chữ bạn chọn hoặc nội dung chính đã làm sạch (Markdown)', 'Chỉ khi bạn bật Cắt trang web (Web Clipper) trong mục Ghi chú và bấm nút cắt trong cửa sổ tiện ích: "Cắt & lưu trang này" tải ngay vào Ludy, còn "Đọc vào khung trên" chỉ điền vào bản nháp trên máy cho đến khi bạn bấm Lưu (Lưu nhanh ghi chú hoặc việc cần làm bằng tay không đọc trang)', 'Lưu ghi chú riêng tư vào không gian Ludy của bạn khi bạn lưu. Không bao giờ chạy nền và từ chối trang nội bộ của trình duyệt'],
          ],
        },
        {
          kind: 'p',
          text: `Ngoài các thao tác bạn chủ động bật và thực hiện nói trên (kiểm tra URL tab đang mở trên bộ nhớ đối chiếu với đúng 4 nguồn cuộc họp đã cấp quyền để hiện chấm xanh, đọc tiêu đề thẻ qua activeTab hoặc lọc lấy tiêu đề phòng họp dạng chữ thuần khi bạn mở cửa sổ tiện ích trên tab họp hợp lệ, đọc nguồn https và đường dẫn của tab bạn đang mở khi bấm "Bắt đầu ghi", hoặc đọc trang http hoặc https khi bạn bật Web Clipper rồi bấm "Cắt & lưu trang này" hay "Đọc vào khung trên"), tiện ích không chạy tập lệnh nền đọc DOM, không tự động kích hoạt mô hình AI (trong Ludy, ${N.gm} vẫn là đồng nghiệp AI điều phối hỏi đáp và giao việc duy nhất), không ghi nhật ký hay lưu URL hoặc tiêu đề xem trước (chỉ tên cuộc họp bạn xác nhận khi bắt đầu ghi mới được giữ lại trên máy cho bản ghi và lịch sử gần đây rồi gửi tới Ludy), và không đọc nội dung, địa chỉ, tiêu đề hay văn bản của bất kỳ trang nào khác bạn truy cập. Tiện ích không tự thu thập hay theo dõi lịch sử duyệt web, vị trí, thông tin tài chính, thanh toán hay sức khỏe và không có công cụ phân tích, đo đạc hay mã định danh quảng cáo; tuy nhiên, bản ghi cuộc họp bạn chọn ghi hoặc nội dung trang web bạn chủ động cắt lưu có thể chứa những thông tin có mặt trong cuộc họp hoặc trang web đó và chỉ được gửi tới không gian Ludy của bạn.`,
        },
        { kind: 'p', text: 'Bước xác nhận đi trước mọi bản ghi:' },
        {
          kind: 'list',
          items: [
            'Trước khi mở bất kỳ thiết bị ghi nào, tiện ích đòi bạn nhập tên cuộc họp, chọn cách đã báo cho người tham gia (nói ở đầu cuộc họp, ghi trong lời mời, hoặc bằng văn bản) và xác nhận rằng mọi người đã được báo và đồng ý.',
            'Ludy lưu xác nhận này cùng với cuộc họp và từ chối nhận âm thanh nếu thiếu nó.',
            'Tiện ích chỉ ghi tab bạn đang mở khi bấm "Bắt đầu ghi". Nó không ghi tab khác và không tự bắt đầu.',
          ],
        },
        { kind: 'p', text: 'Dữ liệu đi đâu:' },
        {
          kind: 'list',
          items: [
            'Tiện ích bản phát hành trên kho chỉ kết nối với Ludy Cloud: đăng nhập trình duyệt tại app.ludy.vn, gọi API tới api.ludy.vn, và khi Ludy Cloud dùng kho lưu trữ đối tượng trực tiếp, tệp ghi âm hoặc video được tải lên qua https tới đúng một địa chỉ tải lên có chữ ký ngắn hạn do api.ludy.vn cấp. Bản phát hành trên kho không có ô nhập máy chủ riêng và không liên lạc địa chỉ nào khác.',
            'Bản ghi chưa tải lên nằm trên máy bạn, trong bộ nhớ riêng của tiện ích, và bị xóa khi đã tải lên xong. Nếu tải lên lỗi, bản ghi còn đó cho đến khi bạn tải lại hoặc xóa khỏi máy.',
            'Đăng nhập diễn ra ở trang đăng nhập của Ludy, mở trong một tab trình duyệt (quay về trang đích nội bộ của tiện ích với app.ludy.vn) hoặc cửa sổ đăng nhập dự phòng. Tiện ích không bao giờ thấy mật khẩu hay phiên đăng nhập của ứng dụng.',
            'Mã đăng nhập của tiện ích chỉ có hiệu lực cho một tổ chức, một thành viên và các tính năng bạn đã bật. Nó hết hạn sau 90 ngày, mất hiệu lực ngay khi bạn bị gỡ khỏi tổ chức, và mỗi lần dùng đều có dòng trong nhật ký kiểm toán.',
          ],
        },
        { kind: 'p', text: 'Quyền trình duyệt mà tiện ích xin, và vì sao:' },
        {
          kind: 'list',
          items: [
            'Lưu trữ (storage): giữ địa chỉ Ludy, mã đăng nhập, các tính năng bạn đã bật, cách thông báo và mẫu biên bản dùng gần nhất (xóa khi tắt Ghi cuộc họp hoặc khi đăng xuất khỏi tài khoản kết nối cuối cùng), giữ bản ghi trên máy đến khi tải lên xong và danh sách tối đa 5 cuộc họp vừa ghi gần đây trong 7 ngày cho từng tài khoản (xóa khi đăng xuất khỏi tổ chức đó); không bao giờ lưu URL tab hay tiêu đề xem trước trước khi bạn bấm ghi.',
            'Đăng nhập (identity): mở trang đăng nhập Ludy trong cửa sổ dự phòng (khi không mở được tab trình duyệt thường) để bạn đăng nhập và cho phép tiện ích.',
            'Địa chỉ api.ludy.vn (quyền máy chủ): gửi bản ghi, thông tin cuộc họp và ghi chú hoặc việc bạn chủ động lưu tới Ludy Cloud, xin phiếu tải tệp, và lấy danh sách tính năng; trang xác nhận đăng nhập mở app.ludy.vn trong tab (web_accessible_resources chỉ cho phép connected.html với app.ludy.vn). Tiện ích không bao giờ xin quyền máy chủ mở rộng trên mọi trang web (không dùng <all_urls> hay tên miền tùy ý); mặc định chỉ có api.ludy.vn, còn 4 nguồn cuộc họp bên dưới chỉ là quyền tùy chọn khi bạn tự bật.',
            'Ghi tab (tabCapture), tài liệu ngoài màn hình (offscreen), tab đang mở (activeTab) và chạy tập lệnh theo ngữ cảnh mở popup (scripting) cho Ghi cuộc họp: chỉ được xin khi bạn bấm bật "Ghi cuộc họp" (hoặc bấm bật tự phát hiện Meet/Zoom/Teams khi nâng cấp); khi bạn tắt "Ghi cuộc họp", tiện ích trả lại tabCapture, offscreen và 4 quyền trang họp ngay, và trả lại activeTab cùng scripting nếu Web Clipper cũng đang tắt. Chúng chỉ ghi âm thanh của tab bạn bấm ghi, kiểm tra URL và tiêu đề thẻ trên 4 nguồn họp qua activeTab lúc mở cửa sổ tiện ích, kiểm tra nguồn https cùng đường dẫn lúc bấm "Bắt đầu ghi" để tránh ghi trùng, và khi có cả scripting lẫn 4 quyền trang họp sẽ lọc cục bộ các phần tử tiêu đề trên trang họp để trả về tối đa một tên phòng họp dạng chữ thuần 200 ký tự (loại bỏ chat, hộp thoại, người dự, điều hướng và biểu mẫu khỏi kết quả, không trả về HTML) khi bạn mở cửa sổ tiện ích.',
            '4 nguồn trang họp tùy chọn (optional_host_permissions: https://meet.google.com/*, https://*.zoom.us/*, https://teams.microsoft.com/*, https://teams.live.com/*): chỉ được xin khi bạn tự bấm bật "Ghi cuộc họp" (hoặc tự phát hiện cuộc họp), và được thu hồi ngay khi tắt "Ghi cuộc họp". Chỉ dùng để kiểm tra URL tab đang mở trên bộ nhớ nhằm hiện chấm xanh (●) khi bạn đang ở trong cuộc họp mà chưa ghi (không đọc DOM ở nền, không ghi nhật ký hay lưu URL, không tự ghi hay gọi AI), và cùng quyền scripting đọc tiêu đề phòng họp dạng chữ thuần khi bạn mở cửa sổ tiện ích.',
            'Tab đang mở (activeTab) và chạy tập lệnh theo thao tác bấm (scripting) cho Cắt trang web: quyền tùy chọn chỉ được xin khi bạn bật Web Clipper trong mục Ghi chú; khi bạn tắt Web Clipper, tiện ích trả lại cả activeTab và scripting ngay nếu Ghi cuộc họp cũng đang tắt (hoặc giữ lại cho Ghi cuộc họp tới khi cả hai đều tắt). Tập lệnh chỉ chạy một lần trên trang http hoặc https đang mở khi bạn bấm "Cắt & lưu trang này" hoặc "Đọc vào khung trên", không bao giờ chạy nền.',
          ],
        },
        { kind: 'p', text: 'Tiện ích không dùng mã tải từ xa: toàn bộ mã nằm trong gói cài đặt.' },
      ],
    },
    {
      id: 'storage',
      title: 'Sau khi tải lên: lưu trữ',
      blocks: [
        {
          kind: 'list',
          items: [
            'Bản ghi đi tới Ludy qua kết nối https.',
            'Âm thanh và video của mỗi cuộc họp được mã hóa (AES-256-GCM) bằng khóa riêng của nó trước khi nằm trong kho lưu trữ. Khóa này được bọc bằng khóa của hệ thống. Tệp tải lên gốc bị xóa khi đã được chuẩn hóa; âm thanh đã chuẩn hóa ở lại. Bản ghi lời, tóm tắt, quyết định và việc cần làm là văn bản trong cơ sở dữ liệu và bị xóa khi hết thời hạn.',
            'Video chỉ được giữ khi bạn tick "Ghi cả video". Nếu không tick, phần hình bị bỏ khi xử lý và không bao giờ được lưu. Video có khóa riêng, nên có thể bị hủy sớm hơn âm thanh, và không bao giờ muộn hơn.',
            'Việc kiểm tra và chuyển đổi tệp chạy trong một container riêng, không có mạng và không có khóa bí mật.',
          ],
        },
      ],
    },
    {
      id: 'readers',
      title: 'Ai đọc được một cuộc họp',
      blocks: [
        {
          kind: 'list',
          items: [
            'Người đọc được: người ghi, và các thành viên được nêu là người tham dự. Người ghi có thể chia sẻ cuộc họp cho cả tổ chức.',
            'Chủ sở hữu và quản trị viên thấy cuộc họp có tồn tại (ngày, độ dài, người ghi) để quản lý ngân sách và thời hạn lưu, nhưng không đọc nội dung của cuộc họp chỉ chia sẻ cho người tham dự. Chủ sở hữu có thể xóa một cuộc họp để đáp ứng yêu cầu về dữ liệu cá nhân mà không cần đọc nó.',
            'Thành viên chỉ xem, các nhân viên AI trong sơ đồ tổ chức và hệ thống không đọc gì từ cuộc họp.',
            'Biên bản gửi tới địa chỉ riêng của thành viên: tính năng này mặc định tắt. Khi chủ sở hữu tổ chức bật nó và một thành viên cài địa chỉ riêng của mình, những phần của biên bản mà thành viên đó chọn (tiêu đề, tóm tắt, quyết định, việc cần làm) được gửi tới địa chỉ đó mỗi khi họ công bố biên bản. Không bao giờ gửi bản ghi lời, âm thanh, video hay thông tin liên hệ của người tham dự. Bản sao dùng để gửi bị xóa khỏi Ludy ngay khi việc gửi xong hoặc khi Ludy ngừng thử gửi. Ludy không thu hồi được bản đã gửi tới địa chỉ đó, và màn hình cài đặt nói rõ điều này trước khi lưu.',
            `${N.gm}, làm việc cho chính người ghi, đọc những gì người ghi đọc, chỉ trong cuộc họp đang xử lý. Kết quả của ${N.gm} (bản ghi lời, tóm tắt, quyết định, việc cần làm) là bản nháp chỉ người ghi thấy, cho đến khi người ghi bấm xuất bản cho những người đọc cuộc họp. Bản nháp chưa xuất bản hết hạn sau 30 ngày. ${N.gm} không tự tạo việc, gửi thư hay gửi thông báo từ nội dung cuộc họp.`,
          ],
        },
      ],
    },
    {
      id: 'transcription',
      title: 'Bản ghi lời và tóm tắt bằng AI',
      blocks: [
        {
          kind: 'list',
          items: [
            'Chỉ chạy khi tổ chức của bạn đã bật và triển khai có cấu hình AI. Khi AI tắt, bản ghi vẫn được lưu và không có gì được gửi tới nhà cung cấp AI nào.',
            'Khi bật, nhà cung cấp phiên âm mà không gian làm việc đó cấu hình nhận các đoạn âm thanh (mỗi đoạn tối đa 10 phút) và gợi ý ngôn ngữ, không nhận gì khác. Tên nhà cung cấp và nơi xử lý là cấu hình của từng triển khai.',
            'Bản tóm tắt dùng mô hình văn bản của triển khai: nó nhận nội dung bản ghi lời, ngày họp và tên người tham dự của cuộc họp đó.',
            'Công ty chạy Ludy trên máy chủ riêng có thể trỏ phiên âm tới một mô hình chạy ngay trên máy của họ; khi đó âm thanh không rời khỏi máy của công ty.',
            'Nhà cung cấp ở ngoài Việt Nam là việc chuyển dữ liệu ra nước ngoài, mà tổ chức phải tự đánh giá.',
            'Kết quả AI là nội dung chưa được kiểm chứng. Người ghi xem và quyết định có xuất bản hay không.',
          ],
        },
      ],
    },
    {
      id: 'retention',
      title: 'Giữ bao lâu',
      blocks: [
        {
          kind: 'table',
          caption: 'Thời hạn giữ một cuộc họp',
          head: ['Dữ liệu', 'Mặc định', 'Tổ chức có thể chọn'],
          rows: [
            ['Âm thanh', '30 ngày sau khi bản ghi lời sẵn sàng', 'Xóa ngay sau khi có bản ghi lời, hoặc 7, 30, 90 ngày'],
            ['Video (nếu có)', '7 ngày', '7 hoặc 30 ngày, không bao giờ lâu hơn âm thanh'],
            ['Bản ghi lời, tóm tắt, quyết định, việc cần làm', '12 tháng', '3, 12 hoặc 24 tháng, hoặc đến khi bị xóa'],
          ],
        },
        {
          kind: 'list',
          items: [
            'Chủ sở hữu hoặc quản trị viên đổi các thiết lập này. Thay đổi chỉ áp dụng cho cuộc họp ghi sau đó, để thời hạn mà người tham gia đã được báo vẫn đúng.',
            'Nếu bản ghi lời chưa bao giờ sẵn sàng (AI tắt, hết ngân sách AI), âm thanh và video vẫn có ngày hết hạn tính từ lúc ghi, nên không bản ghi nào nằm chờ vô thời hạn.',
            'Khi hết hạn hoặc khi cuộc họp bị xóa, khóa mã hóa bị hủy. Âm thanh và video không còn đọc được ngay lúc đó. Nếu hệ thống phải khôi phục từ một bản sao lưu cũ, cuộc họp đã hủy được xóa lại ở lần chạy hằng đêm kế tiếp hoặc khi phát lại tham chiếu xóa. Tệp tải lên chưa mã hóa bị xóa khỏi vùng tạm trong vòng một ngày.',
            'Văn bản (bản ghi lời, tóm tắt, quyết định, việc cần làm) bị xóa bởi tác vụ chạy hằng đêm khi hết hạn, và biến mất khỏi bản sao lưu cơ sở dữ liệu khi các bản sao lưu đó hết hạn.',
            'Một việc được tạo từ mục cần làm là hồ sơ công việc của tổ chức: nó ở lại với nội dung người dùng đã xác nhận, và liên kết về cuộc họp báo "Cuộc họp đã xóa".',
            'Khi một tổ chức bị xóa khỏi Ludy, mọi cuộc họp và khóa của tổ chức đó bị xóa.',
          ],
        },
      ],
    },
    {
      id: 'rights',
      title: 'Quyền của bạn và cách thực hiện',
      blocks: [
        {
          kind: 'list',
          items: [
            'Dừng ghi: tắt "Ghi cuộc họp" trong tiện ích để trả lại quyền ghi tab, quyền scripting (nếu Web Clipper đang tắt) và 4 quyền trang họp tùy chọn, hoặc gỡ tiện ích bất cứ lúc nào.',
            'Thu hồi tiện ích: vào Cài đặt, mục thiết bị đã kết nối, trong Ludy, rồi thu hồi thiết bị. Mã đăng nhập của tiện ích mất hiệu lực ngay.',
            'Xóa một cuộc họp: người ghi xóa cuộc họp của mình trong Ludy. Việc xóa hủy khóa âm thanh ngay. Chủ sở hữu tổ chức xóa được bất kỳ cuộc họp nào của tổ chức (có xác thực lại), mà không cần đọc nó.',
            'Bạn là người tham gia nhưng không dùng Ludy (khách hàng, nhà cung cấp, ứng viên): hãy nói với người ghi hoặc công ty đó. Họ quyết định việc ghi, có thể dừng ghi, và xóa được cuộc họp khi bạn phản đối.',
            'Xem, sao chép, chỉnh sửa hoặc xóa dữ liệu của bạn trong sổ sách của một tổ chức: liên hệ chủ sở hữu hoặc quản trị viên của tổ chức đó trong Ludy trước, vì tổ chức quyết định việc xử lý. Ludy hỗ trợ tổ chức thực hiện yêu cầu của bạn.',
            'Theo Luật Bảo vệ dữ liệu cá nhân số 91/2025/QH15, bạn có quyền được biết, đồng ý hoặc rút lại sự đồng ý, xem và chỉnh sửa dữ liệu, yêu cầu xóa, hạn chế hoặc phản đối việc xử lý, nhận bản sao, khiếu nại, tố cáo và yêu cầu bồi thường. Một số quyền có giới hạn khi pháp luật buộc phải giữ dữ liệu, ví dụ chứng từ kế toán.',
          ],
        },
      ],
    },
    {
      id: 'cloud',
      title: 'Ludy Cloud nói chung',
      blocks: [
        {
          kind: 'p',
          text: `Ludy Cloud (app.ludy.vn) là bản Ludy do ${PRIVACY_OPERATOR} vận hành. Phần này tóm tắt; nó không thay phần về tiện ích ở trên. Chính sách được viết theo Luật Bảo vệ dữ liệu cá nhân số 91/2025/QH15 và Nghị định 356/2025/NĐ-CP.`,
        },
        {
          kind: 'list',
          items: [
            'Dữ liệu tài khoản: họ tên, email, mật khẩu (chỉ lưu dạng băm), yếu tố xác thực hai lớp; và hoạt động như thời điểm đăng nhập, địa chỉ IP, trình duyệt, nhật ký thao tác. Với dữ liệu này, Ludy là bên kiểm soát dữ liệu.',
            'Dữ liệu trong sổ sách của tổ chức (chứng từ, hóa đơn, sao kê, bút toán, và cuộc họp): tổ chức quyết định mục đích xử lý. Ludy là bên xử lý và chỉ làm theo chỉ dẫn của tổ chức.',
            'Lịch Google: chỉ khi một thành viên tự kết nối lịch của mình. Mặc định Ludy chỉ đọc các khoảng giờ bận, không đọc tiêu đề hay người tham dự, và mọi thành viên của tổ chức thấy các khoảng giờ bận này (không kèm nội dung).',
            'Chỉ khi chính thành viên đó bật "Cho Ludy đọc tên và giờ cuộc họp trong lịch" và cho phép thêm một lần trên trang của Google, Ludy đọc từ lịch chính của họ, trong khoảng từ 1 ngày trước đến 7 ngày sau: tên cuộc họp (cắt còn 200 ký tự), giờ bắt đầu và kết thúc, múi giờ, địa chỉ vào họp trên Google Meet, Zoom hoặc Teams, số người được mời, và mã băm HMAC có khóa của tối đa 50 địa chỉ email người được mời (không gồm bản thân và phòng họp, được tính trên bộ nhớ trong lúc đồng bộ để ghép với liên hệ CRM sẵn có trước cuộc họp; địa chỉ email gốc không bao giờ được lưu). Ludy không lưu địa chỉ email người được mời và không đọc tên hiển thị người tham dự, phần mô tả hay tệp đính kèm. Chỉ chính thành viên đó đọc được các dòng này (chủ sở hữu, quản trị viên, thành viên khác và hệ thống không đọc). Chúng bị xóa ngay khi họ tắt việc đọc hoặc ngắt kết nối lịch; các dòng nằm ngoài khoảng trên được dọn đi theo lịch quét, và dòng đã gắn với một cuộc họp đã ghi được giữ cùng cuộc họp đó. Tên cuộc họp có thể chứa tên người khác.',
            'Lịch Outlook (Microsoft): chỉ khi một thành viên tự kết nối lịch của mình. Microsoft chỉ có loại quyền đọc kèm tiêu đề sự kiện, nên quyền được cấp ngay từ lúc kết nối ở mức đó và màn hình nói rõ như vậy; việc Ludy đọc và giữ gì do mã của Ludy và công tắc của thành viên quyết định. Mặc định Ludy chỉ đọc và giữ các khoảng giờ bận. Chỉ khi thành viên bật "Cho Ludy đọc tên và giờ cuộc họp trong lịch", Ludy mới đọc và giữ tên cuộc họp, giờ, địa chỉ vào họp (Teams, hoặc đường dẫn Teams, Zoom hay Google Meet được nhận diện ngay trên bộ nhớ từ mục địa điểm mà không lưu tên phòng hay địa chỉ đường) và số người được mời (Ludy đếm số người được mời và tính mã băm HMAC có khóa của tối đa 50 địa chỉ email không gồm bản thân và phòng họp ngay trên bộ nhớ để ghép với liên hệ CRM sẵn có; địa chỉ email gốc không bao giờ được lưu); Ludy không đọc phần nội dung hay mô tả lời mời và không lưu tệp đính kèm hay chữ của mục địa điểm, trong cùng khoảng từ 1 ngày trước đến 7 ngày sau, với cùng quy tắc về người đọc và việc xóa như lịch Google ở trên.',
            'Mục đích: cung cấp dịch vụ, bảo mật (xác thực đăng nhập, xác thực hai lớp, nhật ký kiểm toán), hỗ trợ và vận hành, và trả lời yêu cầu hợp lệ của cơ quan nhà nước.',
            'Ludy không bán dữ liệu cá nhân, không dùng chứng từ hay sổ sách của bạn để quảng cáo, và không dùng chúng để huấn luyện mô hình AI.',
            'AI với chứng từ: hóa đơn điện tử dạng XML được đọc trực tiếp, không qua AI. PDF và ảnh chụp chứng từ được gửi tới nhà cung cấp AI của triển khai để đọc nội dung. Kết quả luôn được kiểm bằng quy tắc và do người duyệt trước khi ghi sổ.',
            'Bảo mật: dữ liệu giữa các tổ chức được cách ly ở tầng cơ sở dữ liệu; mã hóa đường truyền; xác thực hai lớp cho việc duyệt chứng từ; nhật ký kiểm toán không sửa được; sao lưu hằng ngày có thử khôi phục; giới hạn số lần thử đăng nhập.',
            'Khi xảy ra vi phạm dữ liệu cá nhân, Ludy báo cho cơ quan có thẩm quyền và tổ chức của bạn chậm nhất 72 giờ sau khi phát hiện, theo quy định.',
            'Lưu trữ: dữ liệu của tổ chức được giữ trong suốt thời gian tổ chức dùng Ludy. Khi tổ chức đóng, tổ chức xuất dữ liệu của mình trước, sau đó dữ liệu bị xóa. Địa chỉ email người nhận và tiêu đề trong nhật ký gửi thư bị xóa sau 13 tháng, chỉ giữ mã băm để chặn gửi lại tới địa chỉ đã từ chối. Nhật ký kiểm toán được giữ cùng sổ sách của tổ chức, vì đó là bằng chứng ai đã duyệt gì. Tổ chức tự lưu chứng từ và sổ kế toán theo thời hạn Luật Kế toán yêu cầu, bằng bản xuất của mình.',
          ],
        },
      ],
    },
    {
      id: 'mcp',
      title: 'Ứng dụng AI đã kết nối (MCP / OAuth 2.1)',
      blocks: [
        {
          kind: 'p',
          text: 'Chủ sở hữu hoặc quản trị viên của tổ chức có thể tùy chọn kết nối một ứng dụng AI bên ngoài (như Claude hoặc ChatGPT) với Ludy qua điểm cuối MCP từ xa (POST /mcp) được bảo vệ bằng OAuth 2.1 có PKCE bắt buộc. Phần lõi của Ludy vẫn hoạt động đầy đủ khi không kết nối ứng dụng AI nào.',
        },
        {
          kind: 'p',
          text: 'Thông báo chuyển dữ liệu ra ngoài Ludy: khi bạn cho phép một ứng dụng AI bên ngoài kết nối, dữ liệu doanh nghiệp và thông tin liên hệ mà công cụ MCP trả về (gồm tên, email, số điện thoại, địa chỉ, mã số thuế của khách hàng hoặc nhà cung cấp và chi tiết hóa đơn đã ghi nhận) sẽ rời khỏi Ludy và được nhà cung cấp AI mà bạn chọn (ví dụ Anthropic hoặc OpenAI) xử lý, lưu giữ theo điều khoản và chính sách quyền riêng tư riêng của nhà cung cấp đó. Chỉ kết nối ứng dụng AI mà bạn sẵn sàng chia sẻ cùng loại thông tin đó.',
        },
        {
          kind: 'table',
          caption: 'Phạm vi quyền và dữ liệu MCP',
          head: ['Phạm vi', 'Dữ liệu có thể truy cập', 'Không bao giờ trả về'],
          rows: [
            [
              'ludy.read (mặc định, chỉ đọc)',
              'Tên tổ chức; danh sách khách hàng và nhà cung cấp (tên, email, điện thoại, địa chỉ, mã số thuế); hóa đơn mua bán đã ghi nhận; tổng quan tài chính, dự báo dòng tiền, công nợ mở, số lượng mục khóa sổ cuối tháng và tín hiệu liên ứng dụng; luồng Hộp thư, cơ hội, báo giá, đơn bán hàng và lịch hẹn CRM; bài đăng và kênh Social; hồ sơ eSign không mật; biên bản họp đã xuất bản chia sẻ toàn công ty (chỉ kết nối cấp công ty).',
              'Bảng lương và thu nhập nhân sự; bản ghi tài khoản ngân hàng lưu riêng; ghi chú riêng của từng thành viên và nội dung ghi chú; tệp ghi âm, video và bản ghi lời cuộc họp; cuộc họp chỉ dành cho người tham dự; hồ sơ eSign mật (như hợp đồng nhân sự); mật khẩu, mã ký và thông tin xác thực.',
            ],
            [
              'ludy.social.draft, ludy.engage.write, ludy.ads.draft, ludy.notes.draft_write (quyền ghi tùy chọn)',
              'Chỉ hiện cho chủ sở hữu hoặc quản trị viên kết nối cho công ty, mặc định không tích, và phải tích chọn riêng từng quyền trên màn hình đồng ý. Cho phép tạo bản nháp hoặc đề xuất có gắn nhãn AI (bài Social, chiến dịch quảng cáo, ghi chú báo cáo marketing) và với ludy.engage.write có thể thực hiện ngay các thao tác Hộp thư/CRM mức thấp (gán hoặc đóng luồng, ghi chú nội bộ, chuyển giai đoạn cơ hội, lưu báo giá nháp) được gắn nhãn AI trong Ludy; các thao tác gửi tin hay chi tiêu vẫn tạo đề xuất chờ người duyệt.',
              'Không bao giờ tự ghi sổ kế toán, không duyệt hay chuyển tiền, không tự đăng bài hay gửi tin nhắn cho khách hàng, và không bỏ qua bước người duyệt trong Ludy.',
            ],
            [
              'ludy.member.read (quyền đọc riêng của thành viên, tùy chọn)',
              'Chỉ có trên kết nối gắn với một thành viên khi chính thành viên đó tích chọn; chỉ đọc việc cần làm của chính mình, biên bản họp đã xuất bản mà mình tham dự hoặc ghi, và thông tin cơ bản của ghi chú của chính mình (chỉ tiêu đề và thẻ).',
              'Nội dung thân ghi chú, tệp đính kèm, bản nháp ghi chú AI chưa rà soát, dữ liệu riêng của thành viên khác, bảng lương và bản ghi tài khoản ngân hàng lưu riêng.',
            ],
          ],
        },
        {
          kind: 'list',
          items: [
            'Thu hồi ngay lập tức: bạn có thể ngắt kết nối bất kỳ ứng dụng AI nào bất cứ lúc nào trong Ludy tại Cài đặt, mục "Ứng dụng AI đã kết nối". Quyền truy cập dừng ngay ở yêu cầu tiếp theo. Quyền cũng dừng ngay khi vai trò bị hạ, tài khoản bị gỡ khỏi tổ chức, tổ chức tạm dừng hoặc công tắc dừng AI được bật.',
            'Giới hạn dòng mỗi ngày và thời hạn: mỗi kết nối mặc định chỉ được đọc tối đa 2.000 dòng mỗi ngày (MCP_GRANT_DAILY_ROWS) cho đến 0 giờ UTC, và quyền OAuth có thời hạn tối đa 89 ngày (mã ghép nối dự phòng hết hạn sau 30 ngày).',
            'Nhật ký kiểm toán: mọi lần cấp quyền và mọi lệnh gọi công cụ MCP đều được ghi vào nhật ký kiểm toán không thể sửa của tổ chức, kèm tên ứng dụng, tên công cụ và kết quả.',
          ],
        },
      ],
    },
    {
      id: 'website-analytics',
      title: 'Phân tích lưu lượng trang giới thiệu (Google Analytics 4)',
      blocks: [
        {
          kind: 'p',
          text: 'Trang web giới thiệu công khai của Ludy (ludy.vn và ludy.so) có thể bật Google Analytics 4 (GA4) để đo lưu lượng truy cập tổng hợp và hiệu quả nội dung. Tính năng này chỉ chạy trên trang giới thiệu công khai, không nằm trong tiện ích trình duyệt và không đọc sổ sách hay dữ liệu không gian làm việc của bạn trên Ludy Cloud.',
        },
        {
          kind: 'list',
          items: [
            'Dữ liệu cơ bản: lượt xem trang, trang giới thiệu nguồn truy cập (referrer), loại thiết bị hoặc trình duyệt, và khu vực địa lý ở mức khái quát do Google Analytics 4 xử lý.',
            'Tắt mặc định khi tự triển khai: các bản Ludy tự chạy trên máy chủ riêng (docker compose up) không bật GA4 theo mặc định và chỉ tải mã đo khi quản trị viên chủ động cấu hình biến môi trường NEXT_PUBLIC_GA_MEASUREMENT_ID.',
            'Cách từ chối: bạn có thể chặn hoặc tắt Google Analytics bất cứ lúc nào bằng cài đặt quyền riêng tư của trình duyệt, tiện ích chặn trình theo dõi, hoặc tiện ích tắt Google Analytics chính thức của Google.',
          ],
        },
      ],
    },
    {
      id: 'changes',
      title: 'Thay đổi chính sách',
      blocks: [
        {
          kind: 'p',
          text: 'Chính sách này đang được rà soát và có thể được cập nhật. Khi tiện ích đổi quyền trình duyệt hoặc loại dữ liệu mà nó xử lý, trang này được cập nhật cùng lúc, và phiên bản cùng ngày ở đầu trang đổi theo.',
        },
      ],
    },
  ],
  contact: { emailLead: 'Yêu cầu xóa dữ liệu, xuất dữ liệu hoặc câu hỏi về dữ liệu cá nhân: gửi email tới' },
};
