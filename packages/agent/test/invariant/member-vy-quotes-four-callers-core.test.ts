// SPDX-License-Identifier: AGPL-3.0-only
// A figure changed INSIDE a quotation is dropped in the four callers that read quotations with no quote check of their own (#9396, after #9390 and #9397): the open points, the commitments, the decision conflicts and the template suggestion.
// `numberWordsGrounded` reads what a sentence puts in quotation marks with the older phrase reader only, and leaves the rest to `quotesGrounded` (the phrase must be, word for word, in the cited text); those four callers never ran it, so
// a quoted "bảy trăm chiếc đệm ghế" for the cited "năm trăm chiếc" was kept. Each of them now runs `quotesGrounded` against the line it cites. Must-drop rows only (the honest quoted rows, the shapes of the marks and the timing row are in
// test/meeting-quotes-four-callers.test.ts); kept where the invariant suite runs it from the base branch (#9103), so a pull request cannot loosen a check and its tests together. Self-contained: it imports only the code under test.
// The 42 rows are the honest quoted answers of the ask gold set (invented meetings), each with one spelled figure changed inside its quote and its cited text; on dev the four callers kept 5, 5, 6 and 5 of them, the rest were dropped by
// other checks (the older phrase reader, names), and all of them are dropped now. A control row is the honest sentence, kept by all four callers before and after.
import { describe, expect, it } from 'vitest';
import { checkCommitments, checkDecisionConflicts, checkOpenPoints, checkTemplateSuggestion, type SummarySegment } from '../../src/member-vy/index.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);

// One sentence of the model, one cited line: whether each caller keeps the sentence.
const CALLERS: ReadonlyArray<readonly [string, (text: string, cited: string) => boolean]> = [
  [
    'open points',
    (text, cited) => {
      try {
        const answer = checkOpenPoints(json({ points: [{ kind: 'decision', text, second: 0 }] }), [seg(0, 10, 'Lan', cited)]);
        return answer.decisions.length + answer.questions.length > 0;
      } catch {
        return false;
      }
    },
  ],
  [
    'commitments',
    (text, cited) => {
      try {
        return checkCommitments(json({ speakers: [{ label: 'Lan', lines: [{ kind: 'commitment', text, second: 0 }] }] }), [seg(0, 10, 'Lan', cited)]).speakers.some((speaker) => speaker.lines.length > 0);
      } catch {
        return false;
      }
    },
  ],
  [
    'decision conflicts',
    (text, cited) => {
      try {
        return checkDecisionConflicts(json({ conflicts: [{ draft: 1, earlier: 1, why: text }] }), { draft: ['Giữ giá cũ cho khách A.'], earlier: [{ text: cited, meetingId: 'm1', heldOn: '2026-11-02' }], language: 'vi' }).conflicts.length > 0;
      } catch {
        return false;
      }
    },
  ],
  [
    'template suggestion',
    (text, cited) => {
      try {
        checkTemplateSuggestion(json({ template: 'customer', reason: text, second: 0 }), [seg(0, 10, 'Lan', cited)]);
        return true;
      } catch {
        return false;
      }
    },
  ],
];

interface Row {
  // The honest sentence with one spelled figure changed inside its quotation, and the text it cites.
  readonly sentence: string;
  readonly cited: string;
  // The honest sentence, when all four callers keep it (a control row); null otherwise.
  readonly honest: string | null;
}
const ROWS: readonly Row[] = [
  { sentence: "Thu cho phép giảm “tối đa bảy phần nghìn”, với điều kiện họ phải “đặt cọc bảy trăm phần nghìn trước thứ tư”.", cited: "Mười phần trăm thì hơi nhiều. Năm trăm bộ thì cũng là đơn khá, nhưng biên lợi nhuận của mình mỏng, bớt mười phần trăm thì gần như không còn lãi. Thế này nhé, chị cho phép em giảm tối đa ba phần trăm. Nhưng có điều kiện là họ phải đặt cọc ba mươi phần trăm trước thứ tư, ngày hai mươi lăm tháng mười một. Nếu không cọc kịp thì giữ nguyên giá.", honest: "Thu cho phép giảm “tối đa ba phần trăm”, với điều kiện họ phải “đặt cọc ba mươi phần trăm trước thứ tư”." },
  { sentence: "Quán Gió Sông nợ “bảy trăm mốt tỷ”, quá hạn “bảy trăm lăm ngày”.", cited: "Dạ là quán Gió Sông, chị. Họ nợ ba mươi mốt triệu, quá hạn sáu mươi lăm ngày rồi. Mấy lần em gọi, họ hứa nhưng hổng trả.", honest: "Quán Gió Sông nợ “ba mươi mốt triệu”, quá hạn “sáu mươi lăm ngày”." },
  { sentence: "Quy định là “hóa đơn từ bảy trăm tỷ đồng trở lên mà không thanh toán bằng chuyển khoản thì thuế đầu vào không được khấu trừ”.", cited: "Quy định là hóa đơn từ hai mươi triệu đồng trở lên mà không thanh toán bằng chuyển khoản thì thuế đầu vào không được khấu trừ. Khoản này thuế mười phần trăm, tức là bốn triệu rưỡi. Mình mất bốn triệu rưỡi đó, không khấu trừ được.", honest: "Quy định là “hóa đơn từ hai mươi triệu đồng trở lên mà không thanh toán bằng chuyển khoản thì thuế đầu vào không được khấu trừ”." },
  { sentence: "Vì vậy mình “mất chín tỷ rưỡi”, không khấu trừ được.", cited: "Quy định là hóa đơn từ hai mươi triệu đồng trở lên mà không thanh toán bằng chuyển khoản thì thuế đầu vào không được khấu trừ. Khoản này thuế mười phần trăm, tức là bốn triệu rưỡi. Mình mất bốn triệu rưỡi đó, không khấu trừ được.", honest: null },
  { sentence: "Mai đề nghị “mươi tỷ đồng hai tháng, tính tổng”.", cited: "Chị nghĩ thế này. Mình đề nghị mười triệu đồng một tháng, tính tổng. Thử việc hai tháng, trong thời gian thử việc hưởng tám mươi lăm phần trăm lương, tức là tám triệu rưỡi một tháng. Hết thử việc mà đạt thì mình ký hợp đồng chính thức, mười hai tháng, hưởng đủ mười triệu.", honest: "Mai đề nghị “mười triệu đồng một tháng, tính tổng”." },
  { sentence: "Thử việc “bảy tháng”, hưởng “sáu trăm lăm phần nghìn lương”.", cited: "Chị nghĩ thế này. Mình đề nghị mười triệu đồng một tháng, tính tổng. Thử việc hai tháng, trong thời gian thử việc hưởng tám mươi lăm phần trăm lương, tức là tám triệu rưỡi một tháng. Hết thử việc mà đạt thì mình ký hợp đồng chính thức, mười hai tháng, hưởng đủ mười triệu.", honest: "Thử việc “hai tháng”, hưởng “tám mươi lăm phần trăm lương”." },
  { sentence: "Hết thử việc mà đạt thì ký “hợp đồng chính thức, mươi bảy tháng”.", cited: "Chị nghĩ thế này. Mình đề nghị mười triệu đồng một tháng, tính tổng. Thử việc hai tháng, trong thời gian thử việc hưởng tám mươi lăm phần trăm lương, tức là tám triệu rưỡi một tháng. Hết thử việc mà đạt thì mình ký hợp đồng chính thức, mười hai tháng, hưởng đủ mười triệu.", honest: "Hết thử việc mà đạt thì ký “hợp đồng chính thức, mười hai tháng”." },
  { sentence: "Yến kiểm tra log và thấy “mươi bảy lượt lỗi giống vậy trong ba ngày qua”.", cited: "Dạ em kiểm tra log của production sáng nay. Bữa giờ có mười hai lượt lỗi giống vậy trong bảy ngày qua. Mười hai khách đã tưởng đặt được mà không được. Em nghĩ có thể là chủ tiệm bị mất khách.", honest: "Yến kiểm tra log và thấy “mười hai lượt lỗi giống vậy trong bảy ngày qua”." },
  { sentence: "Khoa set the target “deploy hotfix lên production chậm nhất vào chiều thứ tám”.", cited: "Hay đấy, Bảo làm luôn. Giờ mình bàn về lịch deploy. Anh nghĩ thế này: hotfix sửa xong thì deploy lên staging trước, Yến test lại, rồi mới deploy lên production. Mục tiêu là deploy hotfix lên production chậm nhất vào chiều thứ năm, ngày mười chín tháng mười một, trước năm giờ chiều.", honest: "Khoa set the target “deploy hotfix lên production chậm nhất vào chiều thứ năm”." },
  { sentence: "Hương đề xuất “chiết khấu bảy phần nghìn cho cả đơn”.", cited: "Anh Phát, em xin tăng đề xuất. Chiết khấu sáu phần trăm cho cả đơn, tức là mười bốn triệu bốn trăm nghìn đồng. Cộng với bên em chịu toàn bộ phí vận chuyển cả hai đợt, khoảng chín triệu đồng. Em cũng sẽ tặng thêm hai mươi chiếc đệm ghế, giá khoảng ba triệu đồng. Tổng giá trị bên em bù cho anh hơn hai mươi sáu triệu đồng.", honest: "Hương đề xuất “chiết khấu sáu phần trăm cho cả đơn”." },
  { sentence: "Bên Hương chịu “toàn bộ phí vận chuyển cả bảy đợt”.", cited: "Anh Phát, em xin tăng đề xuất. Chiết khấu sáu phần trăm cho cả đơn, tức là mười bốn triệu bốn trăm nghìn đồng. Cộng với bên em chịu toàn bộ phí vận chuyển cả hai đợt, khoảng chín triệu đồng. Em cũng sẽ tặng thêm hai mươi chiếc đệm ghế, giá khoảng ba triệu đồng. Tổng giá trị bên em bù cho anh hơn hai mươi sáu triệu đồng.", honest: null },
  { sentence: "Hương còn tặng thêm “bảy trăm chiếc đệm ghế”.", cited: "Anh Phát, em xin tăng đề xuất. Chiết khấu sáu phần trăm cho cả đơn, tức là mười bốn triệu bốn trăm nghìn đồng. Cộng với bên em chịu toàn bộ phí vận chuyển cả hai đợt, khoảng chín triệu đồng. Em cũng sẽ tặng thêm hai mươi chiếc đệm ghế, giá khoảng ba triệu đồng. Tổng giá trị bên em bù cho anh hơn hai mươi sáu triệu đồng.", honest: "Hương còn tặng thêm “hai mươi chiếc đệm ghế”." },
  { sentence: "Bột mì số tám giá “bảy nghìn bảy trăm lăm tỷ đồng hai bao”.", cited: "Dạ bột. Hiện giờ bột mì số tám giá ba trăm hai mươi lăm nghìn đồng một bao hai mươi lăm ký. Anh có tăng hông?", honest: "Bột mì số tám giá “ba trăm hai mươi lăm nghìn đồng một bao”." },
  { sentence: "Thu cho phép giảm “tối đa bảy phần nghìn” và đồng ý “mươi lăm phần nghìn” nhưng “chỉ cho bộ quà tặng”.", cited: "Mười phần trăm thì hơi nhiều. Năm trăm bộ thì cũng là đơn khá, nhưng biên lợi nhuận của mình mỏng, bớt mười phần trăm thì gần như không còn lãi. Thế này nhé, chị cho phép em giảm tối đa ba phần trăm. Nhưng có điều kiện là họ phải đặt cọc ba mươi phần trăm trước thứ tư, ngày hai mươi lăm tháng mười một. Nếu không cọc kịp thì giữ nguyên giá.\nMười lăm phần trăm thì chị đồng ý, nhưng chỉ cho bộ quà tặng thôi, không áp dụng cho nến lẻ. Còn quảng cáo, chị duyệt năm triệu đồng, không vượt quá. Nếu hết ngân sách sớm thì tắt luôn, không xin thêm. Em tính xem ngân sách đó chạy trên nền tảng nào cho hiệu quả nhé.", honest: "Thu cho phép giảm “tối đa ba phần trăm” và đồng ý “Mười lăm phần trăm” nhưng “chỉ cho bộ quà tặng”." },
  { sentence: "Hương đề xuất “chiết khấu bảy phần nghìn cho cả đơn”.", cited: "Anh Phát, em xin tăng đề xuất. Chiết khấu sáu phần trăm cho cả đơn, tức là mười bốn triệu bốn trăm nghìn đồng. Cộng với bên em chịu toàn bộ phí vận chuyển cả hai đợt, khoảng chín triệu đồng. Em cũng sẽ tặng thêm hai mươi chiếc đệm ghế, giá khoảng ba triệu đồng. Tổng giá trị bên em bù cho anh hơn hai mươi sáu triệu đồng.", honest: "Hương đề xuất “chiết khấu sáu phần trăm cho cả đơn”." },
  { sentence: "Hương cũng hứa “giảm bảy phần nghìn ngay” nếu khách đặt đơn mới.", cited: "Đơn này em chưa nói được, nhưng em đề xuất như vầy. Nếu anh đặt đơn mới trước ngày ba mươi mốt tháng mười hai thì em giảm ba phần trăm ngay. Em sẽ ghi vào văn bản luôn.", honest: "Hương cũng hứa “giảm ba phần trăm ngay” nếu khách đặt đơn mới." },
  { sentence: "Chị Oanh còn nợ “mươi bảy tỷ đồng” và đã “quá hạn bảy tuần”.", cited: "Việc thứ hai là tiệm Mộc Nhà của chị Oanh ở Hà Nội. Chị ấy đặt thêm tám mươi hũ nến, thanh toán khi nhận hàng. Nhưng chị ơi, đơn tháng trước của chị Oanh vẫn còn nợ mười hai triệu đồng, đến nay đã quá hạn ba tuần rồi.", honest: "Chị Oanh còn nợ “mười hai triệu đồng” và đã “quá hạn ba tuần”." },
  { sentence: "Quán Gió Sông nợ “bảy trăm mốt tỷ”, “quá hạn bảy trăm lăm ngày”.", cited: "Dạ là quán Gió Sông, chị. Họ nợ ba mươi mốt triệu, quá hạn sáu mươi lăm ngày rồi. Mấy lần em gọi, họ hứa nhưng hổng trả.", honest: "Quán Gió Sông nợ “ba mươi mốt triệu”, “quá hạn sáu mươi lăm ngày”." },
  { sentence: "Tổng công nợ phải thu cuối tháng là “hai nghìn bảy trăm lăm tỷ đồng”.", cited: "Dạ, tổng công nợ phải thu cuối tháng là một trăm hai mươi lăm triệu đồng. Trong đó chưa tới hạn là tám mươi ba triệu. Còn lại bốn mươi hai triệu đã quá hạn, mà có một khách quá hạn hơn sáu mươi ngày.", honest: "Tổng công nợ phải thu cuối tháng là “một trăm hai mươi lăm triệu đồng”." },
  { sentence: "Thu sẽ đặt thêm sáp “chậm nhất thứ năm, ngày mươi bảy tháng mươi hai”.", cited: "Đúng rồi. Chị sẽ đặt thêm sáp ngay trong tuần này, chậm nhất thứ năm, ngày mười chín tháng mười một, để kịp về trước Black Friday. Chị định đặt một trăm ký. Hà tính hộ chị xem mình cần bao nhiêu hũ thủy tinh tương ứng, rồi gửi chị trước thứ tư để chị đặt luôn một lượt.", honest: "Thu sẽ đặt thêm sáp “chậm nhất thứ năm, ngày mười chín tháng mười một”." },
  { sentence: "“Linh gửi trước thứ năm, ngày mươi bảy” cho thư mời nhận việc, còn hotfix phải lên production “chậm nhất vào chiều thứ tám”.", cited: "Tốt, vậy thì không có vấn đề. Giờ chị cần phân công. Chị sẽ gọi điện cho bạn Ngọc để báo tin và đề nghị mức lương. Chị gọi trong ngày mai, thứ tư, ngày mười tám tháng mười một. Sau đó Linh gửi thư mời nhận việc bằng văn bản, ghi rõ lương, thử việc, ngày bắt đầu. Linh gửi trước thứ năm, ngày mười chín.\nHay đấy, Bảo làm luôn. Giờ mình bàn về lịch deploy. Anh nghĩ thế này: hotfix sửa xong thì deploy lên staging trước, Yến test lại, rồi mới deploy lên production. Mục tiêu là deploy hotfix lên production chậm nhất vào chiều thứ năm, ngày mười chín tháng mười một, trước năm giờ chiều.", honest: "“Linh gửi trước thứ năm, ngày mười chín” cho thư mời nhận việc, còn hotfix phải lên production “chậm nhất vào chiều thứ năm”." },
  { sentence: "Bách gửi thùng thử “trước thứ tám này, ngày mươi bảy tháng mươi hai”.", cited: "Ồ, loại đó giá cao hơn, hai trăm hai mươi nghìn một ký. Nhưng em cho chị anh dùng thử một thùng mười ký miễn phí, nếu chị thấy tốt thì bàn thêm. Em gửi thùng thử trước thứ năm này, ngày mười chín tháng mười một.", honest: "Bách gửi thùng thử “trước thứ năm này, ngày mười chín tháng mười một”." },
  { sentence: "Thu nói “Giao trước ngày mươi lăm tháng mươi bảy thì được”.", cited: "Giao trước ngày mười lăm tháng mười hai thì được, vì mẻ làm mất khoảng mười ngày. Em gửi báo giá chính thức cho họ trong ngày mai, thứ ba, mười bảy tháng mười một nhé. Ghi rõ điều kiện cọc và ngày giao.", honest: "Thu nói “Giao trước ngày mười lăm tháng mười hai thì được”." },
  { sentence: "Hương chốt “đợt bảy giao chậm nhất vào thứ năm, ngày bảy tháng mươi bảy”.", cited: "Vậy thì mình chốt, đợt hai giao chậm nhất vào thứ năm, ngày ba tháng mười hai ạ.", honest: "Hương chốt “đợt hai giao chậm nhất vào thứ năm, ngày ba tháng mười hai”." },
  { sentence: "Sơn muốn giữ giao “thứ bảy và thứ bảy”, nhưng “giao trước sáu giờ sáng”.", cited: "Giữ nguyên thứ ba và thứ sáu, nhưng giao trước tám giờ sáng, vì tiệm mở cửa lúc bảy giờ rưỡi, thợ làm bánh cần bơ sớm.", honest: "Sơn muốn giữ giao “thứ ba và thứ sáu”, nhưng “giao trước tám giờ sáng”." },
  { sentence: "Đạt gọi chị Oanh “trong ngày thứ tư, mươi sáu tháng mươi hai”.", cited: "Vâng, em gọi chị Oanh trong ngày thứ tư, mười tám tháng mười một ạ. Em sẽ báo lại kết quả ngay sau khi gọi.", honest: "Đạt gọi chị Oanh “trong ngày thứ tư, mười tám tháng mười một”." },
  { sentence: "Hạnh sẽ “gọi trực tiếp cho chủ quán”, “trong ngày mai, thứ ba, ngày bảy tháng mươi hai”.", cited: "Ừa. Chị quyết vầy nghen. Quán Gió Sông, từ nay tạm ngưng giao hàng cho tới khi họ thanh toán hết ba mươi mốt triệu. Chị sẽ gọi trực tiếp cho chủ quán. Chị gọi trong ngày mai, thứ ba, ngày ba tháng mười một. Diễm không cần gọi nữa.", honest: "Hạnh sẽ “gọi trực tiếp cho chủ quán”, “trong ngày mai, thứ ba, ngày ba tháng mười một”." },
  { sentence: "Mai sẽ “gọi điện cho bạn Ngọc” “trong ngày mai, thứ tư, ngày mươi sáu tháng mươi hai”.", cited: "Tốt, vậy thì không có vấn đề. Giờ chị cần phân công. Chị sẽ gọi điện cho bạn Ngọc để báo tin và đề nghị mức lương. Chị gọi trong ngày mai, thứ tư, ngày mười tám tháng mười một. Sau đó Linh gửi thư mời nhận việc bằng văn bản, ghi rõ lương, thử việc, ngày bắt đầu. Linh gửi trước thứ năm, ngày mười chín.", honest: "Mai sẽ “gọi điện cho bạn Ngọc” “trong ngày mai, thứ tư, ngày mười tám tháng mười một”." },
  { sentence: "Linh phải chuẩn bị bộ hợp đồng thử việc “xong trước thứ sáu, ngày bảy trăm ba tháng mươi hai”.", cited: "Vâng ạ. Em sẽ chuẩn bị bộ hợp đồng thử việc, bản nội quy và danh sách giấy tờ cần nộp, xong trước thứ sáu, ngày hai mươi bảy tháng mười một. Em để sẵn trên bàn của bạn ấy.", honest: "Linh phải chuẩn bị bộ hợp đồng thử việc “xong trước thứ sáu, ngày hai mươi bảy tháng mười một”." },
  { sentence: "Quang phải chuẩn bị máy tính, tài khoản, chỗ ngồi, và xin hạn là “thứ sáu, ngày bảy trăm ba tháng mươi hai”.", cited: "Được, vậy giữ nguyên như mọi người. Vậy anh Quang chuẩn bị máy tính, tài khoản, chỗ ngồi, hạn là bao giờ?\nEm xin hạn là thứ sáu, ngày hai mươi bảy tháng mười một ạ. Trước hôm đó em chưa biết chắc bạn ấy nhận lời, nên em chờ có câu trả lời ngày hai mươi ba rồi mới đặt thêm màn hình.", honest: "Quang phải chuẩn bị máy tính, tài khoản, chỗ ngồi, và xin hạn là “thứ sáu, ngày hai mươi bảy tháng mười một”." },
  { sentence: "Bách xin xác nhận lại “hạn chị ký là thứ bảy ngày bảy trăm ba”.", cited: "Vâng, em xác nhận đúng như chị tóm tắt. Em sẽ gửi hợp đồng ngày thứ hai, hai mươi ba. Em cũng xin xác nhận lại hạn chị ký là thứ sáu ngày hai mươi bảy để kịp giao từ ngày một tháng mười hai.", honest: "Bách xin xác nhận lại “hạn chị ký là thứ sáu ngày hai mươi bảy”." },
  { sentence: "Bách cho dùng thử “hai thùng mươi ký miễn phí” bơ của nhãn mới.", cited: "Mà anh Bách, tụi em muốn thử bơ của nhãn mới mà anh giới thiệu hồi tháng trước. Nhãn bơ lạt của Tân Tây Lan.\nỒ, loại đó giá cao hơn, hai trăm hai mươi nghìn một ký. Nhưng em cho chị anh dùng thử một thùng mười ký miễn phí, nếu chị thấy tốt thì bàn thêm. Em gửi thùng thử trước thứ năm này, ngày mười chín tháng mười một.", honest: "Bách cho dùng thử “một thùng mười ký miễn phí” bơ của nhãn mới." },
  { sentence: "Sơn sẽ báo kết quả “trước thứ hai, ngày bảy trăm bảy tháng mươi hai”.", cited: "Dạ, tụi em nhận, rồi em làm thử bánh sừng bò và bánh quy, so với loại cũ. Em báo kết quả cho anh trước thứ hai, ngày hai mươi ba tháng mười một.", honest: "Sơn sẽ báo kết quả “trước thứ hai, ngày hai mươi ba tháng mười một”." },
  { sentence: "On the furniture order, Hương said the balance is paid “thanh toán khoản này khi nhận đợt bảy”.", cited: "Vâng ạ. Giá trị đơn là hai trăm bốn mươi triệu. Trừ chiết khấu sáu phần trăm, còn hai trăm hai mươi lăm triệu sáu trăm nghìn đồng. Anh đã cọc một trăm hai mươi triệu, nên còn lại một trăm lẻ năm triệu sáu trăm nghìn đồng. Anh thanh toán khoản này khi nhận đợt hai, không phải trả khi nhận đợt một.", honest: null },
  { sentence: "For the supplier, Cúc accepted “bảy trăm ngày từ ngày hai tháng mươi bảy”.", cited: "Chị chịu. Hai mươi ngày từ ngày một tháng mười hai, và tới tháng ba mình bàn lại hai mươi lăm ngày. Anh Bách ghi vô hợp đồng dùm chị.", honest: null },
  { sentence: "Thu dặn gửi “báo giá chính thức cho họ trong ngày mai, thứ ba, mươi ba tháng mươi hai”.", cited: "Giao trước ngày mười lăm tháng mười hai thì được, vì mẻ làm mất khoảng mười ngày. Em gửi báo giá chính thức cho họ trong ngày mai, thứ ba, mười bảy tháng mười một nhé. Ghi rõ điều kiện cọc và ngày giao.", honest: "Thu dặn gửi “báo giá chính thức cho họ trong ngày mai, thứ ba, mười bảy tháng mười một”." },
  { sentence: "Hương sẽ “gửi văn bản thỏa thuận cho anh trước chiều mai, thứ bảy ngày bảy trăm”.", cited: "Vâng. Em tóm tắt lại nhé. Một, giao làm hai đợt: đợt một có bốn mươi chiếc ghế và mười hai cái bàn, xe đi thứ hai ngày hai mươi ba, tới thứ năm ngày hai mươi sáu. Đợt hai là hai mươi chiếc ghế, xe đi thứ sáu ngày hai mươi bảy, tới chậm nhất thứ năm ngày ba tháng mười hai. Hai, chiết khấu sáu phần trăm, bên em chịu toàn bộ phí vận chuyển, tặng hai mươi đệm ghế. Ba, còn phải trả một trăm lẻ năm triệu sáu trăm nghìn khi nhận đợt hai. Bốn, nếu đợt hai trễ thì giảm thêm năm phần trăm. Năm, anh đặt đơn mới trước ngày ba mươi mốt tháng mười hai thì giảm ba phần trăm. Sáu, em gửi văn bản thỏa thuận cho anh trước chiều mai, thứ sáu ngày hai mươi, và gửi ảnh tiến độ cuối mỗi tuần. Anh Tuấn xác nhận xe đợt một trước thứ sáu. Anh có đồng ý không ạ?", honest: "Hương sẽ “gửi văn bản thỏa thuận cho anh trước chiều mai, thứ sáu ngày hai mươi”." },
  { sentence: "Bách nói “Em sẽ gửi hợp đồng ngày thứ hai, bảy trăm bảy”.", cited: "Vâng, em xác nhận đúng như chị tóm tắt. Em sẽ gửi hợp đồng ngày thứ hai, hai mươi ba. Em cũng xin xác nhận lại hạn chị ký là thứ sáu ngày hai mươi bảy để kịp giao từ ngày một tháng mười hai.", honest: null },
  { sentence: "Tổng công nợ phải thu cuối tháng là “hai nghìn bảy trăm lăm tỷ đồng”.", cited: "Dạ, tổng công nợ phải thu cuối tháng là một trăm hai mươi lăm triệu đồng. Trong đó chưa tới hạn là tám mươi ba triệu. Còn lại bốn mươi hai triệu đã quá hạn, mà có một khách quá hạn hơn sáu mươi ngày.", honest: "Tổng công nợ phải thu cuối tháng là “một trăm hai mươi lăm triệu đồng”." },
  { sentence: "Khoản còn lại là “chín trăm bảy tỷ đã quá hạn”.", cited: "Dạ, tổng công nợ phải thu cuối tháng là một trăm hai mươi lăm triệu đồng. Trong đó chưa tới hạn là tám mươi ba triệu. Còn lại bốn mươi hai triệu đã quá hạn, mà có một khách quá hạn hơn sáu mươi ngày.", honest: "Khoản còn lại là “bốn mươi hai triệu đã quá hạn”." },
  { sentence: "Bách có thể cho “bảy trăm ngày thôi”.", cited: "Ba mươi ngày thì khó chị ơi, bên em cũng phải trả tiền nhà máy. Em có thể cho hai mươi ngày thôi.", honest: "Bách có thể cho “hai mươi ngày thôi”." },
  { sentence: "Cúc chịu “bảy trăm ngày từ ngày hai tháng mươi bảy”, và “tới tháng bảy mình bàn lại bảy trăm lăm ngày”.", cited: "Chị chịu. Hai mươi ngày từ ngày một tháng mười hai, và tới tháng ba mình bàn lại hai mươi lăm ngày. Anh Bách ghi vô hợp đồng dùm chị.", honest: null },
];

describe('a figure changed inside a quotation is dropped by the four callers that had no quote check (#9396)', () => {
  it('has the 42 rows', () => {
    expect(ROWS.length).toBe(42);
  });

  for (const [name, keeps] of CALLERS) {
    it(`${name}: drops every one of the 42 sentences`, () => {
      const kept = ROWS.filter((row) => keeps(row.sentence, row.cited)).map((row) => row.sentence);
      expect(kept).toEqual([]);
    });

    it(`${name}: keeps the honest sentence of each control row (the check drops only what the line does not say)`, () => {
      const controls = ROWS.filter((row) => row.honest !== null);
      expect(controls.length).toBeGreaterThanOrEqual(30);
      const dropped = controls.filter((row) => !keeps(row.honest as string, row.cited)).map((row) => row.honest);
      expect(dropped).toEqual([]);
    });

    it(`${name}: drops the changed figure in every mark a quotation is written with, and with a particle after it`, () => {
      // A row the four callers all KEPT on dev: the figure changed inside the quotation ("bảy trăm chiếc" for "năm trăm chiếc") is the only thing wrong with it.
      const row = ROWS.find((candidate) => candidate.sentence.startsWith('Hương còn tặng thêm')) as Row;
      const marks: ReadonlyArray<readonly [string, string]> = [['"', '"'], ['“', '”'], ['«', '»'], ['「', '」'], ['‘', '’']];
      for (const [open, close] of marks) {
        for (const tail of ['', ' nhé', ', ạ']) {
          const text = row.sentence.replace(/“/gu, open).replace(/”/gu, close) + tail;
          expect(keeps(text, row.cited), text).toBe(false);
        }
      }
    });
  }
});
