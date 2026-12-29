// SPDX-License-Identifier: AGPL-3.0-only
// Pure queue filtering, Today notice localization and action-guard state selectors for mobile approvals (issue #4881).

import type { Translate } from '../../i18n.ts';
import type { HrDecisionStage } from './actions.ts';
import type { CachedApprovalSummary, CachedTodayNotice } from './cache.ts';
import { isEngageBlockingWarning } from './engage-format.ts';
import { formatMoney, type Locale } from './format.ts';
import {
  isAdsProposalKind,
  isEngageProposalKind,
  isSupportedMobileInboxKind,
  type ChartAccount,
  type EinvoiceIssueDetail,
  type InboxDetail,
  type OrgDetail,
  type SocialPostDetail,
} from './model.ts';

export type QueueFilter = 'all' | 'finance' | 'hr' | 'social' | 'engage';

const BLOCKING_CHECK_ID_SET = new Set(['currency', 'lines_sum', 'total', 'amount_scale']);

const TODAY_KEY_TEMPLATES: Record<string, { vi: string; en: string }> = {
  financeProposalsVendor: {
    vi: '{count} hóa đơn của {party} chờ bạn duyệt',
    en: '{count} invoice(s) from {party} waiting for your approval',
  },
  financeProposalsCustomer: {
    vi: '{count} hóa đơn bán cho {party} chờ bạn duyệt',
    en: '{count} invoice(s) to {party} waiting for your approval',
  },
  financeProposalsOther: {
    vi: '{count} chứng từ chờ bạn duyệt',
    en: '{count} document(s) waiting for your approval',
  },
  financeProposalsMore: {
    vi: '{count} chứng từ khác của các nhà cung cấp còn lại chờ bạn duyệt',
    en: '{count} more document(s) from other vendors waiting for approval',
  },
  financeChecksFailed: {
    vi: '{count} chứng từ có kiểm tra không đạt, cần xem lại',
    en: '{count} document(s) have a failed check to look at',
  },
  financeChecksWarn: {
    vi: '{count} chứng từ có cảnh báo cần xem',
    en: '{count} document(s) have a warning to look at',
  },
  financeEinvoiceAttention: {
    vi: '{count} hóa đơn bán hàng cần kiểm tra lại (bị từ chối, lỗi gửi hoặc chưa có phản hồi)',
    en: '{count} sales invoice(s) need attention (rejected, failed or unanswered)',
  },
  financeOriginalsNeeded: {
    vi: '{count} hóa đơn cần tải bản gốc từ cổng thuế',
    en: '{count} invoice(s) need the original fetched',
  },
  financeOriginalsFlagged: {
    vi: '{count} bản gốc khác số tiền hóa đơn hoặc chưa xác thực được',
    en: '{count} original(s) differ from posted figures or cannot be verified',
  },
  financeStatementsStaged: {
    vi: '{count} sao kê ngân hàng đang chờ bạn xác nhận',
    en: '{count} bank statement(s) waiting for confirmation',
  },
  financeRemindersDue: {
    vi: '{count} khách hàng quá hạn chưa được nhắc tuần này',
    en: '{count} overdue customer(s) have not been reminded this week',
  },
  financeBankLinesOpen: {
    vi: '{count} dòng sao kê chưa gắn phiếu thu/chi',
    en: '{count} statement line(s) have no voucher',
  },
  financeStockLow: {
    vi: '{count} mặt hàng tồn kho thấp nên xem xét nhập thêm',
    en: '{count} item(s) running low in stock',
  },
  financeVatDue: {
    vi: 'Tờ khai thuế GTGT kỳ {period}: hạn nộp {date}',
    en: 'VAT return for {period}: due on {date}',
  },
  financePeriodClose: {
    vi: 'Khóa sổ kỳ {period} trước ngày {date}',
    en: 'Lock books of {period} before {date}',
  },
  'signals.wonDealNoInvoice': {
    vi: 'Deal đã thắng {days} ngày trước mà chưa có hóa đơn bán hàng cho khách này',
    en: 'A deal won {days} day(s) ago has no sales invoice for this customer yet',
  },
  'signals.wonDealNoInvoiceMore': {
    vi: '{count} deal khác đã thắng mà chưa có hóa đơn bán hàng',
    en: '{count} more deal(s) won with no sales invoice',
  },
  'signals.overdueReceivableOpenDeal': {
    vi: 'Khách này có công nợ quá hạn {days} ngày mà vẫn còn deal đang mở',
    en: 'Customer has a receivable {days} day(s) overdue and still has an open deal',
  },
  'signals.overdueReceivableOpenDealMore': {
    vi: '{count} khách khác có công nợ quá hạn mà vẫn còn deal đang mở',
    en: '{count} more customer(s) have an overdue receivable and an open deal',
  },
  'signals.supplierBankChanged': {
    vi: 'Nhà cung cấp đã đổi tài khoản ngân hàng {days} ngày trước và có {count} khoản chi đang chờ: kiểm tra lại tài khoản trước khi trả',
    en: 'Supplier changed bank account {days} day(s) ago with {count} payment(s) waiting: verify account before paying',
  },
  'signals.supplierBankChangedMore': {
    vi: '{count} nhà cung cấp khác đã đổi tài khoản ngân hàng và có khoản chi đang chờ',
    en: '{count} more supplier(s) changed bank account and have a payment waiting',
  },
  'signals.supplierBankChangedUnchecked': {
    vi: '{count} nhà cung cấp đã đổi tài khoản ngân hàng gần đây; hãy tự xem các khoản chi đang chờ trước khi trả',
    en: '{count} supplier(s) changed bank account recently; check waiting payments before paying',
  },
  'signals.supplierBankChangedPartial': {
    vi: 'Bạn chỉ xem được một phần dữ liệu nhà cung cấp; hãy tự kiểm tra các khoản chi đang chờ trước khi trả',
    en: 'You can see only part of supplier data; check waiting payments yourself before paying',
  },
  'signals.conversationUnanswered': {
    vi: 'Khách này nhắn đã {hours} giờ chưa được trả lời và vẫn còn deal đang mở',
    en: 'Customer wrote {hours} hour(s) ago without a reply and still has an open deal',
  },
  'signals.conversationUnansweredMore': {
    vi: '{count} khách khác nhắn quá 24 giờ chưa được trả lời và vẫn còn deal đang mở',
    en: '{count} more customer(s) waited over 24 hours without a reply and still have an open deal',
  },
  'signals.contactAttention.quoteViewed': {
    vi: 'Khách vừa xem báo giá',
    en: 'Contact viewed a quote',
  },
  'signals.contactAttention.quoteExpiring': {
    vi: 'Báo giá sắp hết hạn',
    en: 'Quote is expiring soon',
  },
  'signals.contactAttention.quoteUnanswered': {
    vi: 'Báo giá đã gửi quá 7 ngày chưa có trả lời',
    en: 'Sent quote has no reply after 7 days',
  },
  'signals.contactAttention.customerReplied': {
    vi: 'Khách nhắn lại sau thời gian dài',
    en: 'Contact replied after a quiet spell',
  },
  'signals.contactAttention.envelopeOpened': {
    vi: 'Người ký vừa mở hồ sơ ký',
    en: 'Signer opened the signing envelope',
  },
  'signals.contactAttention.invoiceOverdue': {
    vi: 'Hóa đơn quá hạn {days} ngày',
    en: 'Invoice overdue by {days} day(s)',
  },
  'projects.taskOverdue': {
    vi: 'Một việc dự án của bạn đã quá hạn',
    en: 'A project task for you is overdue',
  },
  'projects.taskOverdueDays': {
    vi: 'Một việc dự án của bạn đã quá hạn {days} ngày',
    en: 'A project task for you is {days} day(s) overdue',
  },
  'projects.taskDueToday': {
    vi: 'Một việc dự án của bạn đến hạn hôm nay',
    en: 'A project task for you is due today',
  },
  'projects.ownerTaskOverdue': {
    vi: 'Một việc trong dự án bạn phụ trách đã quá hạn',
    en: 'A task in a project you own is overdue',
  },
  'projects.ownerTaskOverdueDays': {
    vi: 'Một việc trong dự án bạn phụ trách đã quá hạn {days} ngày',
    en: 'A task in a project you own is {days} day(s) overdue',
  },
  'projects.vacantSeat': {
    vi: 'Một việc trong dự án bạn phụ trách đang giao cho vị trí trống',
    en: 'A task in a project you own is assigned to a vacant seat',
  },
  'projects.waitingStuck': {
    vi: 'Một việc trong dự án bạn phụ trách đang chờ {days} ngày chưa có cập nhật',
    en: 'A task in a project you own has waited {days} day(s) without an update',
  },
  'projects.blockingTasks': {
    vi: 'Một việc bạn phụ trách trong dự án đang chặn {count} việc mở',
    en: 'A task you own in a project is blocking {count} open task(s)',
  },
  'projects.budgetWarning': {
    vi: 'Một dự án bạn quản lý đã dùng {pct}% dự toán',
    en: 'A project you manage has used {pct}% of its budget',
  },
  'projects.budgetExceeded': {
    vi: 'Một dự án bạn quản lý đã chạm {pct}% dự toán',
    en: 'A project you manage has reached {pct}% of its budget',
  },
  'projects.costBudgetWarning': {
    vi: 'Chi phí thực của một dự án bạn quản lý đã đạt {pct}% dự toán',
    en: 'Actual cost on a project you manage has reached {pct}% of its budget',
  },
  'projects.costBudgetExceeded': {
    vi: 'Chi phí thực của một dự án bạn quản lý đã chạm {pct}% dự toán',
    en: 'Actual cost on a project you manage has hit {pct}% of its budget',
  },
  'projects.marginNegative': {
    vi: 'Một dự án bạn quản lý có biên lợi nhuận âm (chi phí đạt {pct}% dự toán)',
    en: 'A project you manage has negative gross margin (actual cost at {pct}% of budget)',
  },
  'projects.marginThin': {
    vi: '{count} dự án đang triển khai có biên lợi nhuận mỏng dưới 20% cần rà soát',
    en: '{count} active project(s) have a thin profit margin under 20%',
  },
  'projects.okrSlippingProjects': {
    vi: '{count} dự án liên kết mục tiêu công ty đang chậm tiến độ cần rà soát',
    en: '{count} project(s) linked to a company OKR are slipping',
  },
  'projects.milestonePendingAcceptance': {
    vi: '{count} cột mốc đã hoàn thành cần nghiệm thu để thu tiền',
    en: '{count} completed milestone(s) need client acceptance before billing',
  },
  'projects.milestoneBillingOverdue': {
    vi: '{count} cột mốc thanh toán đã quá hạn xuất hóa đơn hoặc thu tiền',
    en: '{count} billable milestone(s) are overdue for invoicing or collection',
  },
  'projects.retainerHoursCapOver': {
    vi: '{count} gói dịch vụ định kỳ đã chạm hoặc vượt 100% hạn mức giờ kỳ này',
    en: '{count} retainer project(s) reached or exceeded 100% of this cycle hours cap',
  },
  'projects.retainerHoursCapWarning': {
    vi: '{count} gói dịch vụ định kỳ đã dùng từ 80% hạn mức giờ kỳ này',
    en: '{count} retainer project(s) used at least 80% of this cycle hours cap',
  },
  'projects.retainerRenewalDue': {
    vi: '{count} gói dịch vụ định kỳ sắp đến hạn hoặc quá hạn gia hạn hợp đồng',
    en: '{count} retainer project(s) due or overdue for contract renewal',
  },
  'projects.expensesMissingVoucher': {
    vi: '{count} khoản chi phí dự án đã phát sinh quá 7 ngày chưa đề nghị hạch toán',
    en: '{count} project expense(s) are over 7 days old without a Finance voucher proposal',
  },
  'projects.expensesUnbilledPassthrough': {
    vi: '{count} khoản chi hộ dự án đã phát sinh quá 7 ngày chưa lập hóa đơn thu lại khách',
    en: '{count} billable pass-through project expense(s) are over 7 days old and still unbilled',
  },
  'projects.portalDocRequestsOverdue': {
    vi: '{count} yêu cầu tài liệu trên cổng khách hàng đã quá hạn',
    en: '{count} client portal document request(s) are overdue',
  },
  'projects.timesheetUnsubmittedDrafts': {
    vi: '{count} lượt ghi giờ nháp từ tuần trước của bạn chưa gửi duyệt',
    en: '{count} draft time entry(s) from prior weeks still need submission',
  },
  'projects.timesheetPendingApproval': {
    vi: '{count} lượt chấm công đã gửi đang chờ bạn duyệt quá 3 ngày',
    en: '{count} submitted time entry(s) waiting over 3 days for approval',
  },
  'projects.timeUnbilledStale': {
    vi: '{count} lượt giờ công tính phí đã duyệt quá 7 ngày chưa lập hóa đơn',
    en: '{count} approved billable time entry(s) over 7 days old are still unbilled',
  },
  'projects.changeOrdersPendingClient': {
    vi: '{count} đề nghị phát sinh đã gửi khách hàng quá 3 ngày chưa phản hồi',
    en: '{count} change order(s) have been awaiting client approval for over 3 days',
  },
  'projects.esignUnsignedOverdue': {
    vi: '{count} hồ sơ eSign dự án đã gửi quá 3 ngày chưa hoàn tất ký',
    en: '{count} project eSign envelope(s) have been awaiting signature for over 3 days',
  },
  'projects.portalCsatRecoveryNeeded': {
    vi: '{count} đánh giá hài lòng trên cổng khách hàng dưới 4 sao cần xử lý khắc phục',
    en: '{count} client portal CSAT rating(s) at 3 stars or below need recovery follow-up',
  },
  'projects.retentionReleaseDueSoon': {
    vi: '{count} khoản tiền giữ lại bảo hành dự án sắp đến hạn giải tỏa trong 14 ngày',
    en: '{count} project retention holdback(s) due for release within 14 days',
  },
  'projects.warrantyExpiringSoon': {
    vi: '{count} thẻ bảo hành dự án sắp hết hạn trong 30 ngày',
    en: '{count} project warranty(s) expiring within 30 days',
  },
  'projects.warrantyDefectSlaBreach': {
    vi: '{count} phiếu báo lỗi bảo hành đã quá hạn SLA xử lý',
    en: '{count} warranty defect ticket(s) breached SLA response deadline',
  },
  'projects.triageReadyToNotify': {
    vi: '{count} yêu cầu từ hội thoại khách hàng đã hoàn thành công việc, sẵn sàng báo khách',
    en: '{count} client conversation request(s) finished work and are ready to report back to the client',
  },
  'projects.more': {
    vi: '{count} việc dự án khác cần bạn xem',
    en: '{count} more project task(s) need your attention',
  },
  'sign.approvalWaiting': {
    vi: 'Một hồ sơ ký kết nháp đang chờ bạn duyệt trước khi gửi',
    en: 'A draft signing envelope is waiting for your pre-send approval',
  },
  'sign.approvalChangesRequested': {
    vi: 'Một hồ sơ ký kết nháp cần chỉnh sửa theo phản hồi duyệt nội bộ',
    en: 'A draft signing envelope needs edits after internal review',
  },
  'sign.approvalReadyToSend': {
    vi: 'Một hồ sơ ký kết đã được duyệt nội bộ và sẵn sàng gửi đi',
    en: 'An approved draft signing envelope is ready to send',
  },
  'sign.envelopeDeclinedToday': {
    vi: 'Một hồ sơ ký kết vừa bị từ chối hôm nay',
    en: 'A signing envelope was declined today',
  },
  'sign.envelopeDeclinedDays': {
    vi: 'Một hồ sơ ký kết đã bị từ chối {days} ngày trước',
    en: 'A signing envelope was declined {days} day(s) ago',
  },
  'sign.envelopeExpiringHours': {
    vi: 'Một hồ sơ ký kết sẽ hết hạn trong {hours} giờ tới',
    en: 'A signing envelope expires in {hours} hour(s)',
  },
  'sign.envelopeStalledAfterReminders': {
    vi: 'Một hồ sơ ký kết vẫn đang chờ ký sau {days} ngày kể từ {count} lần nhắc tự động',
    en: 'A signing envelope is still awaiting signature {days} day(s) after {count} automatic reminder(s)',
  },
  'sign.more': {
    vi: '{count} hồ sơ ký kết khác cần bạn xem',
    en: '{count} more signing envelope(s) need your attention',
  },
  'sign.obligationExpiryToday': {
    vi: 'Một hợp đồng đã ký hết hạn hôm nay',
    en: 'A signed contract expires today',
  },
  'sign.obligationRenewalWindowOpen': {
    vi: 'Một hợp đồng đã ký đang trong thời hạn báo trước gia hạn (còn {days} ngày)',
    en: 'A signed contract is in its renewal notice window ({days} day(s) left)',
  },
  'sign.obligationRenewalSoon': {
    vi: 'Một hợp đồng đã ký còn {days} ngày đến hạn báo trước gia hạn',
    en: 'A signed contract reaches its renewal notice date in {days} day(s)',
  },
  'sign.obligationOverdueDays': {
    vi: 'Một nghĩa vụ hợp đồng đã quá hạn {days} ngày',
    en: 'A contract obligation is {days} day(s) overdue',
  },
  'sign.obligationDueToday': {
    vi: 'Một nghĩa vụ hợp đồng đến hạn hôm nay',
    en: 'A contract obligation is due today',
  },
  'sign.obligationDueSoon': {
    vi: 'Một nghĩa vụ hợp đồng đến hạn trong {days} ngày',
    en: 'A contract obligation is due in {days} day(s)',
  },
  'sign.obligationMore': {
    vi: '{count} hợp đồng gia hạn hoặc nghĩa vụ khác cần bạn xem',
    en: '{count} more contract renewal(s) or obligation(s) need your review',
  },
  'sign.postSealPendingCount': {
    vi: '{count} hợp đồng đã ký chờ bàn giao sau ký',
    en: '{count} signed contract(s) pending post-seal handoff',
  },
  'hr.probationEnding': {
    vi: '{count} nhân sự sắp hết thử việc trong 7 ngày tới',
    en: '{count} employee(s) nearing end of probation in 7 days',
  },
  'hr.contractsExpiring': {
    vi: '{count} hợp đồng sắp hết hạn trong 30 ngày tới',
    en: '{count} contract(s) expiring within 30 days',
  },
  'hr.contractsExpired': {
    vi: '{count} nhân sự đang làm việc có hợp đồng đã quá hạn',
    en: '{count} active employee(s) have expired contracts',
  },
  'hr.workPermitsExpiring': {
    vi: '{count} giấy phép lao động sắp hết hạn trong 60 ngày tới',
    en: '{count} work permit(s) expiring within 60 days',
  },
  'hr.workPermitsExpired': {
    vi: '{count} nhân sự có giấy phép lao động đã quá hạn',
    en: '{count} employee(s) have expired work permits',
  },
  'hr.laborReport01Pli': {
    vi: 'Báo cáo lao động 01/PLI kỳ {period} cần nộp trước {date}',
    en: 'Labor report 01/PLI for {period} due before {date}',
  },
  'hr.leaveApprovalsPending': {
    vi: '{count} đơn xin nghỉ phép đang chờ duyệt',
    en: '{count} leave request(s) waiting for approval',
  },
  'hr.deptLeave': {
    vi: '{count} đơn xin nghỉ phép của bộ phận đang chờ bạn duyệt',
    en: '{count} department leave request(s) waiting for your review',
  },
  'hr.salaryAdvancePendingFinal': {
    vi: '{count} đơn tạm ứng lương đang chờ duyệt chính thức',
    en: '{count} salary advance request(s) waiting for final approval',
  },
  'hr.businessTripPendingFinal': {
    vi: '{count} đơn công tác đang chờ duyệt chính thức',
    en: '{count} business trip request(s) waiting for final approval',
  },
  'hr.payrollAdjustmentsPending': {
    vi: '{count} khoản truy lĩnh hoặc bù trừ lương đang chờ duyệt',
    en: '{count} payroll adjustment(s) waiting for approval',
  },
  'hr.deptSalaryAdvances': {
    vi: '{count} đơn tạm ứng lương của bộ phận đang chờ bạn duyệt cấp 1',
    en: '{count} department salary advance request(s) waiting for L1 review',
  },
  'hr.deptBusinessTrips': {
    vi: '{count} đơn công tác của bộ phận đang chờ bạn duyệt cấp 1',
    en: '{count} department business trip request(s) waiting for L1 review',
  },
  'hr.teamBirthdays': {
    vi: '{count} đồng nghiệp có sinh nhật sắp tới (gần nhất ngày {date})',
    en: '{count} teammate(s) have upcoming birthdays (next on {date})',
  },
  'hr.teamAnniversaries': {
    vi: '{count} đồng nghiệp tròn kỷ niệm làm việc từ 1 năm trở lên (gần nhất ngày {date})',
    en: '{count} teammate(s) reach a 1+ year work anniversary (next on {date})',
  },
  'social.review': {
    vi: '{count} bài đang chờ bạn duyệt',
    en: '{count} post(s) waiting for your approval',
  },
  'social.channels': {
    vi: '{count} kênh mạng xã hội cần kết nối lại',
    en: '{count} social channel(s) need reconnecting',
  },
  'social.attention': {
    vi: '{count} bài đăng lỗi hoặc đang tạm dừng',
    en: '{count} post(s) failed or paused',
  },
  'social.due': {
    vi: 'Một bài lên lịch trong 24 giờ tới vẫn chưa được duyệt',
    en: 'A post scheduled in the next 24 hours is awaiting approval',
  },
  'social.dueTitled': {
    vi: '"{title}" lên lịch trong 24 giờ tới nhưng chưa được duyệt',
    en: '"{title}" is scheduled in the next 24 hours and awaiting approval',
  },
  'social.dueOverdue': {
    vi: 'Một bài đã đến giờ đăng nhưng chưa được duyệt',
    en: 'A post past its scheduled time is still awaiting approval',
  },
  'social.dueOverdueTitled': {
    vi: '"{title}" đã đến giờ đăng nhưng chưa được duyệt',
    en: '"{title}" was meant to go out and is awaiting approval',
  },
  'social.dueMore': {
    vi: '{count} bài khác sắp tới giờ đăng nhưng chưa được duyệt',
    en: '{count} more scheduled post(s) awaiting approval',
  },
  'social.pack_tet': {
    vi: '{days} ngày nữa đến Tết: chuẩn bị bộ bài',
    en: '{days} day(s) to Tết: get the pack ready',
  },
  'social.pack_women_day': {
    vi: '{days} ngày nữa đến 8/3: chuẩn bị bộ bài',
    en: '{days} day(s) to 8/3: get the pack ready',
  },
  'social.pack_vietnam_women_day': {
    vi: '{days} ngày nữa đến 20/10: chuẩn bị bộ bài',
    en: '{days} day(s) to 20/10: get the pack ready',
  },
  'social.pack_black_friday': {
    vi: '{days} ngày nữa đến Black Friday: chuẩn bị bộ bài',
    en: '{days} day(s) to Black Friday: get the pack ready',
  },
  'ads.paceOrg': {
    vi: 'Với tốc độ hiện tại, tổ chức sẽ vượt hạn mức chi tiêu tháng',
    en: 'At this pace the org passes its monthly spend cap',
  },
  'ads.paceAccount': {
    vi: 'Với tốc độ hiện tại, {account} sẽ vượt hạn mức tháng',
    en: 'At this pace {account} passes its monthly spend cap',
  },
  'ads.dayOrgDaily': {
    vi: 'Tổ chức đã chi gấp {ratio} lần phần của một ngày theo hạn mức ngày vào {day}',
    en: 'The org spent {ratio}x its share of the daily spend cap on {day}',
  },
  'ads.dayOrgMonthly': {
    vi: 'Tổ chức đã chi gấp {ratio} lần phần của một ngày theo hạn mức tháng vào {day}',
    en: 'The org spent {ratio}x its share of the monthly spend cap on {day}',
  },
  'ads.dayAccountDaily': {
    vi: '{account} đã chi gấp {ratio} lần phần của một ngày theo hạn mức ngày vào {day}',
    en: '{account} spent {ratio}x its share of the daily spend cap on {day}',
  },
  'ads.dayAccountMonthly': {
    vi: '{account} đã chi gấp {ratio} lần phần của một ngày theo hạn mức tháng vào {day}',
    en: '{account} spent {ratio}x its share of the monthly spend cap on {day}',
  },
  'ads.cpr': {
    vi: '{campaign} ({account}): chi phí mỗi kết quả gấp {ratio} lần mức thường thấy',
    en: '{campaign} ({account}): cost per result is {ratio}x usual',
  },
  'ads.cprMore': {
    vi: '{count} chiến dịch khác có chi phí mỗi kết quả tăng cao',
    en: '{count} more campaign(s) have elevated cost per result',
  },
  'ads.autopilotPaused': {
    vi: 'Autopilot đã tạm dừng chiến dịch trên {account}; mở trang Quảng cáo để kiểm tra và bật lại thủ công nếu muốn',
    en: 'Autopilot paused campaigns on {account}; open Ads to review and resume manually if needed',
  },
  'ads.autopilotEscalated': {
    vi: 'Autopilot gửi cảnh báo cần xem xét trên {account}; mở trang Quảng cáo để kiểm tra',
    en: 'Autopilot raised an alert on {account}; open Ads to review',
  },
  'crm.noActivity': {
    vi: 'Nhắc: deal đã {days} ngày chưa có cập nhật',
    en: 'Reminder: deal has had no update for {days} day(s)',
  },
  'crm.pastClose': {
    vi: 'Nhắc: deal đã quá ngày dự kiến chốt {days} ngày',
    en: 'Reminder: deal is {days} day(s) past expected close',
  },
  'crm.quoteUnanswered': {
    vi: 'Báo giá đã gửi {days} ngày chưa có phản hồi',
    en: 'Quote sent {days} day(s) ago has no answer',
  },
  'crm.quoteExpiring': {
    vi: 'Báo giá sắp hết hiệu lực',
    en: 'Quote is about to expire',
  },
  'crm.quoteDiscountApproval': {
    vi: 'Một báo giá giảm giá vượt ngưỡng đang chờ bạn duyệt',
    en: 'A quote discount above your threshold is waiting for your approval',
  },
  'crm.nextStepsMore': {
    vi: '{count} deal khác cần được theo dõi',
    en: '{count} more deal(s) need follow-up',
  },
  'crm.dealClosesToday': {
    vi: 'Deal dự kiến chốt hôm nay',
    en: 'Deal expected to close today',
  },
  'crm.booking': {
    vi: 'Lịch hẹn lúc {time}',
    en: 'Appointment at {time}',
  },
  'crm.bookingTomorrow': {
    vi: 'Lịch hẹn ngày mai lúc {time}',
    en: 'Appointment tomorrow at {time}',
  },
  'crm.bookingPrepared': {
    vi: 'Lịch hẹn lúc {time}: Dy đã chuẩn bị bản tóm tắt cho bạn',
    en: 'Appointment at {time}: Dy has prepared a brief for you',
  },
  'crm.bookingTomorrowPrepared': {
    vi: 'Lịch hẹn ngày mai lúc {time}: Dy đã chuẩn bị bản tóm tắt cho bạn',
    en: 'Appointment tomorrow at {time}: Dy has prepared a brief for you',
  },
  'wake.unanswered': {
    vi: '{count}{plus} hội thoại đã chờ quá {hours} giờ chưa được trả lời',
    en: '{count}{plus} conversation(s) waited over {hours} hour(s) without a reply',
  },
  'wake.replyWindow': {
    vi: '{count}{plus} hội thoại sắp hết thời hạn trả lời (trong {hours} giờ)',
    en: '{count}{plus} conversation(s) nearing reply window limit (within {hours} hour(s))',
  },
  'wake.postComments': {
    vi: '{count}{plus} bình luận mới dưới bài đã đăng chưa được trả lời',
    en: '{count}{plus} new comment(s) on a published post without a reply',
  },
  'conversations.unanswered': {
    vi: '{count} tin nhắn khách hàng đang chờ trả lời',
    en: '{count} customer message(s) waiting for reply',
  },
  'conversations.oneUnanswered': {
    vi: 'Một khách hàng ({provider}) đang chờ bạn trả lời',
    en: 'A customer ({provider}) is waiting for your reply',
  },
  'conversations.channelUnanswered': {
    vi: '{count} khách hàng ({provider}) đang chờ bạn trả lời',
    en: '{count} customer(s) ({provider}) waiting for your reply',
  },
  'conversations.channelUnanswered.facebook_page': {
    vi: '{count} khách trên Facebook đang chờ bạn trả lời',
    en: '{count} customer(s) on Facebook waiting for your reply',
  },
  'conversations.channelUnanswered.instagram': {
    vi: '{count} khách trên Instagram đang chờ bạn trả lời',
    en: '{count} customer(s) on Instagram waiting for your reply',
  },
  'conversations.channelUnanswered.zalo_oa': {
    vi: '{count} khách trên Zalo đang chờ bạn trả lời',
    en: '{count} customer(s) on Zalo waiting for your reply',
  },
  'conversations.channelUnanswered.telegram': {
    vi: '{count} khách trên Telegram đang chờ bạn trả lời',
    en: '{count} customer(s) on Telegram waiting for your reply',
  },
  'conversations.channelUnanswered.whatsapp': {
    vi: '{count} khách trên WhatsApp đang chờ bạn trả lời',
    en: '{count} customer(s) on WhatsApp waiting for your reply',
  },
  'conversations.channelUnanswered.tiktok_shop': {
    vi: '{count} khách trên TikTok Shop đang chờ bạn trả lời',
    en: '{count} customer(s) on TikTok Shop waiting for your reply',
  },
  'conversations.channelUnanswered.web_chat': {
    vi: '{count} khách trên Chat trực tuyến đang chờ bạn trả lời',
    en: '{count} visitor(s) on Website chat waiting for your reply',
  },
  'conversations.channelUnanswered.email': {
    vi: '{count} khách qua email đang chờ bạn trả lời',
    en: '{count} customer(s) via email waiting for your reply',
  },
  'conversations.channelUnanswered.other': {
    vi: '{count} khách đang chờ bạn trả lời',
    en: '{count} customer(s) waiting for your reply',
  },
  'meetings.draftsWaiting': {
    vi: '{count} biên bản nháp đang chờ bạn công bố',
    en: '{count} set(s) of draft minutes waiting for you to publish',
  },
  'meetings.unrecordedEvents': {
    vi: '{count} cuộc họp trong lịch hôm nay chưa có bản ghi',
    en: '{count} meeting(s) in your calendar today have nothing recorded',
  },
  'meetings.nextToday': {
    vi: 'Cuộc họp tiếp theo của bạn hôm nay lúc {time}, hôm nay còn {count} cuộc',
    en: 'Your next meeting is today at {time}, {count} left today',
  },
};

const CHANNEL_LABELS: Record<string, { vi: string; en: string }> = {
  facebook_page: { vi: 'Facebook', en: 'Facebook' },
  instagram: { vi: 'Instagram', en: 'Instagram' },
  zalo_oa: { vi: 'Zalo OA', en: 'Zalo OA' },
  telegram: { vi: 'Telegram', en: 'Telegram' },
  whatsapp: { vi: 'WhatsApp', en: 'WhatsApp' },
};

const TODAY_FALLBACK_KIND_LABELS: Record<CachedTodayNotice['kind'], { vi: string; en: string }> = {
  flag: { vi: 'Cảnh báo cần xem', en: 'Warning needs review' },
  proposal: { vi: 'Đề xuất chờ duyệt', en: 'Proposal awaiting approval' },
  message: { vi: 'Tin nhắn chờ trả lời', en: 'Message awaiting reply' },
  deadline: { vi: 'Mục sắp đến hạn', en: 'Upcoming deadline' },
};

const TODAY_APP_LABELS: Record<string, { vi: string; en: string }> = {
  finance: { vi: 'Tài chính', en: 'Finance' },
  hr: { vi: 'Nhân sự', en: 'HR' },
  crm: { vi: 'CRM', en: 'CRM' },
  social: { vi: 'Mạng xã hội', en: 'Social' },
  ads: { vi: 'Quảng cáo', en: 'Ads' },
  conversations: { vi: 'Hội thoại', en: 'Inbox' },
  projects: { vi: 'Dự án', en: 'Projects' },
  sign: { vi: 'Ký số', en: 'eSign' },
  notes: { vi: 'Ghi chú', en: 'Notes' },
  meetings: { vi: 'Cuộc họp', en: 'Meetings' },
};

export function filterGroupForSummary(item: CachedApprovalSummary): Exclude<QueueFilter, 'all'> {
  if (item.source === 'hr_leave' || item.source === 'hr_salary_advance' || item.source === 'hr_business_trip') {
    return 'hr';
  }
  if (item.source === 'social_post' || item.subtype.startsWith('social.')) return 'social';
  if (item.subtype.startsWith('finance.')) return 'finance';
  return 'engage';
}

export function filterQueueItems(
  items: readonly CachedApprovalSummary[],
  filter: QueueFilter,
): CachedApprovalSummary[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => filterGroupForSummary(item) === filter);
}

export function formatTodayNoticeTitle(notice: CachedTodayNotice, locale: Locale = 'vi'): string {
  const normalizedKey = notice.titleKey.replace(/^today\.items\./, '');
  const entry = TODAY_KEY_TEMPLATES[normalizedKey];
  if (entry) {
    if (normalizedKey === 'conversations.oneUnanswered' && !notice.titleParams?.provider) {
      return locale === 'vi'
        ? 'Một khách hàng đang chờ bạn trả lời'
        : 'A customer is waiting for your reply';
    }
    const template = entry[locale];
    if (!notice.titleParams) return template;
    return template.replace(/\{(\w+)\}/g, (match, name: string) => {
      if (name === 'provider') {
        const rawProvider = String(notice.titleParams?.provider ?? '');
        const mapped = CHANNEL_LABELS[rawProvider]?.[locale];
        if (mapped) return mapped;
        return rawProvider || (locale === 'vi' ? 'kênh khác' : 'channel');
      }
      const val = notice.titleParams?.[name];
      return val !== undefined ? String(val) : name === 'plus' ? '' : match;
    });
  }
  // Localized fallback for future non-core modules: keep message readable in the viewer's language without raw dotted keys.
  const kindLabel = TODAY_FALLBACK_KIND_LABELS[notice.kind][locale];
  const appLabel = TODAY_APP_LABELS[notice.app]?.[locale] ?? notice.app;
  const baseLabel = appLabel ? `${appLabel}: ${kindLabel}` : kindLabel;
  const countVal = notice.titleParams?.count ?? notice.count;
  if (countVal !== null && countVal !== undefined) {
    return `${baseLabel} (${String(countVal)})`;
  }
  return baseLabel;
}

export function isRevenueAccountCode(code: string): boolean {
  return /^(5|711|3387)/.test(code);
}

export function pickableAccountsForMobile(
  accounts: readonly ChartAccount[],
  direction: 'purchase' | 'sale',
  current?: string | null,
): ChartAccount[] {
  const wantRevenue = direction === 'sale';
  return accounts.filter((acct) => {
    if (current && acct.code === current) return true;
    return acct.active && isRevenueAccountCode(acct.code) === wantRevenue;
  });
}

interface InboxActionGuards {
  inFlightExtraction: boolean;
  hasBlockingChecks: boolean;
  hasEngageBlockingFlag: boolean;
  hasUnclassifiedLines: boolean;
  missingForeignRate: boolean;
  unsupportedOnMobile: boolean;
  payloadReady: boolean;
  needsFailedAck: boolean;
  needsSigAck: boolean;
  needsFourEyes: boolean;
  cannotActOnMobile: boolean;
  canApproveNow: boolean;
  canEditNow: boolean;
  canRejectNow: boolean;
  showWebPrimary: boolean;
}

export function resolveInboxActionGuards(
  detail: InboxDetail | null,
  options: {
    isOffline: boolean;
    editingAccounts: boolean;
    acceptFailedChecks: boolean;
    acceptUnverifiedSig: boolean;
    einvoiceLoaded?: boolean;
    adsLoaded?: boolean;
    journalLoaded?: boolean;
  },
): InboxActionGuards {
  if (!detail) {
    return {
      inFlightExtraction: false,
      hasBlockingChecks: false,
      hasEngageBlockingFlag: false,
      hasUnclassifiedLines: false,
      missingForeignRate: false,
      unsupportedOnMobile: false,
      payloadReady: false,
      needsFailedAck: false,
      needsSigAck: false,
      needsFourEyes: false,
      cannotActOnMobile: false,
      canApproveNow: false,
      canEditNow: false,
      canRejectNow: false,
      showWebPrimary: false,
    };
  }
  const inFlightExtraction = detail.extraction?.inFlight === true;
  const unsupportedOnMobile = !isSupportedMobileInboxKind(detail.kind);
  const purchase = detail.payload;

  const hasBlockingChecks =
    purchase?.checks.some((c) => c.status === 'fail' && BLOCKING_CHECK_ID_SET.has(c.id)) ?? false;
  const hasEngageBlockingFlag = isEngageBlockingWarning(detail);
  const hasUnclassifiedLines = detail.unclassifiedLines > 0;
  const missingForeignRate = Boolean(
    (detail.kind === 'finance.purchase' || detail.kind === 'finance.sale') &&
      purchase &&
      purchase.invoice.currency.toUpperCase() !== 'VND' &&
      !purchase.invoice.foreign,
  );

  let payloadReady = false;
  if (detail.kind === 'finance.purchase' || detail.kind === 'finance.sale') {
    payloadReady = purchase !== null;
  } else if (detail.kind === 'finance.cash_voucher') {
    payloadReady = detail.voucher !== null;
  } else if (detail.kind === 'finance.journal_voucher') {
    payloadReady = detail.journalVoucher !== null;
  } else if (detail.kind === 'finance.journal_reversal') {
    payloadReady = detail.reversal !== null && options.journalLoaded === true;
  } else if (detail.kind === 'finance.einvoice_issue') {
    payloadReady = options.einvoiceLoaded === true;
  } else if (detail.kind === 'finance.supplier_payment') {
    payloadReady = detail.supplierPayment != null;
  } else if (isAdsProposalKind(detail.kind)) {
    payloadReady = options.adsLoaded === true;
  } else {
    payloadReady = detail.engage !== null;
  }

  const needsFailedAck = !hasBlockingChecks && detail.failedChecks > 0;
  const needsSigAck =
    detail.signatureStatus === 'unverified' || purchase?.signature?.status === 'unverified';
  const needsFourEyes = !detail.canApprove && detail.approveReason === 'four_eyes';
  const cannotActOnMobile =
    unsupportedOnMobile || !payloadReady || (!detail.canApprove && !detail.canEdit && !detail.canReject);

  const canWrite = !options.isOffline && !options.editingAccounts && !inFlightExtraction;
  const checksSatisfied =
    !hasBlockingChecks &&
    !hasEngageBlockingFlag &&
    !hasUnclassifiedLines &&
    !missingForeignRate &&
    (!needsFailedAck || options.acceptFailedChecks) &&
    (!needsSigAck || options.acceptUnverifiedSig);

  return {
    inFlightExtraction,
    hasBlockingChecks,
    hasEngageBlockingFlag,
    hasUnclassifiedLines,
    missingForeignRate,
    unsupportedOnMobile,
    payloadReady,
    needsFailedAck,
    needsSigAck,
    needsFourEyes,
    cannotActOnMobile,
    canApproveNow: canWrite && !unsupportedOnMobile && payloadReady && detail.canApprove && checksSatisfied,
    canEditNow: !options.isOffline && !inFlightExtraction && detail.canEdit && purchase !== null,
    canRejectNow: canWrite && !unsupportedOnMobile && payloadReady && detail.canReject,
    showWebPrimary:
      unsupportedOnMobile ||
      needsFourEyes ||
      hasBlockingChecks ||
      hasEngageBlockingFlag ||
      missingForeignRate ||
      cannotActOnMobile,
  };
}

export function shouldShowEngageHiddenBanner(detail: InboxDetail | null): boolean {
  return Boolean(detail && !detail.engage && isEngageProposalKind(detail.kind));
}

// The warnings an Engage card carries on the phone, as i18n keys. A campaign send reaches real people and cannot be taken back; when the AI named no time (no `sendAt` field) it goes out as soon as the approver approves.
export function engageWarningKeys(detail: InboxDetail | null): Array<'approvals.detail.engageEmailSends' | 'approvals.detail.engageEmailNow'> {
  if (!detail?.engage || detail.kind !== 'email.campaign_schedule') return [];
  return detail.engage.fields.some((f) => f.key === 'sendAt') ? ['approvals.detail.engageEmailSends'] : ['approvals.detail.engageEmailSends', 'approvals.detail.engageEmailNow'];
}

interface SocialActionGuards {
  pendingVariants: SocialPostDetail['variants'];
  singleVariant: SocialPostDetail['variants'][number] | null;
  isMultiDecision: boolean;
  isFourEyesBlocked: boolean;
  alreadyApprovedByMe: boolean;
  clientWaitingOnly: boolean;
  hasBlockingBannedWord: boolean;
  hasUnpreviewableMedia: boolean;
  missingChecklistCount: number;
  canApproveNow: boolean;
  canRequestChangesNow: boolean;
  canRejectNow: boolean;
  showWebPrimary: boolean;
}

export function resolveSocialActionGuards(
  summary: Pick<CachedApprovalSummary, 'multiDecisionOnly'>,
  post: SocialPostDetail | null,
  options: {
    isOffline: boolean;
    currentUserId: string | null;
    tickedChecklistIds: Record<string, boolean>;
  },
): SocialActionGuards {
  const pendingVariants = (post?.variants ?? []).filter((v) => v.status === 'in_review');
  const isMultiDecision = summary.multiDecisionOnly || pendingVariants.length > 1;
  const singleVariant = !isMultiDecision && pendingVariants.length === 1 ? (pendingVariants[0] ?? null) : null;

  const isOwnPost = Boolean(options.currentUserId && post?.authorUserId === options.currentUserId);
  const isFourEyesBlocked = Boolean(singleVariant?.review.fourEyes && isOwnPost);
  const alreadyApprovedByMe = Boolean(
    options.currentUserId && singleVariant?.review.approvedBy.includes(options.currentUserId),
  );
  const clientWaitingOnly = Boolean(
    singleVariant &&
      singleVariant.review.approvedBy.length >= singleVariant.review.required &&
      singleVariant.review.client,
  );
  const hasBlockingBannedWord = Boolean(
    singleVariant &&
      (singleVariant.bannedWordsStatus === 'too_complex' ||
        singleVariant.bannedWords?.some((w) => w.level === 'block')),
  );
  const hasUnpreviewableMedia = Boolean(singleVariant && (singleVariant.media?.length ?? 0) > 0);

  const requiredChecks = singleVariant?.checklist ?? [];
  const missingChecklistCount = requiredChecks.filter((c) => options.tickedChecklistIds[c.id] !== true).length;

  const canActSingle = Boolean(post && singleVariant && !isMultiDecision && !options.isOffline);
  return {
    pendingVariants,
    singleVariant,
    isMultiDecision,
    isFourEyesBlocked,
    alreadyApprovedByMe,
    clientWaitingOnly,
    hasBlockingBannedWord,
    hasUnpreviewableMedia,
    missingChecklistCount,
    canApproveNow:
      canActSingle &&
      !isFourEyesBlocked &&
      !alreadyApprovedByMe &&
      !clientWaitingOnly &&
      !hasBlockingBannedWord &&
      !hasUnpreviewableMedia &&
      missingChecklistCount === 0,
    canRequestChangesNow: canActSingle,
    canRejectNow: canActSingle,
    showWebPrimary:
      isMultiDecision ||
      isFourEyesBlocked ||
      alreadyApprovedByMe ||
      clientWaitingOnly ||
      hasBlockingBannedWord ||
      hasUnpreviewableMedia,
  };
}

interface HrActionGuards {
  isRoleBlocked: boolean;
  hasLiveItem: boolean;
  approveStage: Exclude<HrDecisionStage, 'reject'>;
  canApproveNow: boolean;
  canRejectNow: boolean;
  showWebPrimary: boolean;
}

export function resolveHrActionGuards(
  summary: Pick<CachedApprovalSummary, 'source' | 'subtype' | 'leaveStatus'>,
  role: OrgDetail['role'],
  options: {
    isOffline: boolean;
    hasLiveItem: boolean;
    canApproveL1?: boolean;
  },
): HrActionGuards {
  const isAdminOrOwner = role === 'owner' || role === 'admin';
  const isRoleBlocked =
    summary.source === 'hr_leave' && summary.leaveStatus === 'pending_final' && !isAdminOrOwner;
  const isPendingL1 =
    summary.source === 'hr_leave'
      ? summary.leaveStatus === 'pending_l1'
      : options.canApproveL1 === true && summary.subtype === 'pending_l1';

  const approveStage: Exclude<HrDecisionStage, 'reject'> = isPendingL1 ? 'approve_l1' : 'approve_final';
  const actionable = options.hasLiveItem && !options.isOffline && !isRoleBlocked;

  return {
    isRoleBlocked,
    hasLiveItem: options.hasLiveItem,
    approveStage,
    canApproveNow: actionable,
    canRejectNow: actionable,
    showWebPrimary: isRoleBlocked,
  };
}

interface EinvoiceIssueCardView {
  sellerLabel: string | null;
  buyerName: string | null;
  buyerTaxCodeLabel: string | null;
  totalText: string;
  visibleLines: Array<{ lineNo: number; text: string }>;
  showAllLinesLabel: string | null;
}

/** Builds localized display lines for the mobile e-invoice issue approval card (#2636). */
export function buildEinvoiceIssueCardView(
  detail: EinvoiceIssueDetail,
  options: {
    locale: Locale;
    t: Translate;
    showAllLines: boolean;
    initialLinesPreview: number;
  },
): EinvoiceIssueCardView {
  const sellerName = detail.sellerName?.trim() || null;
  const buyerName = detail.buyerName?.trim() || null;
  const buyerTaxCode = detail.buyerTaxCode?.trim() || null;
  const linesToShow = options.showAllLines ? detail.lines : detail.lines.slice(0, options.initialLinesPreview);
  return {
    sellerLabel: sellerName ? options.t('approvals.detail.einvoiceSeller', { name: sellerName }) : null,
    buyerName,
    buyerTaxCodeLabel: buyerTaxCode ? `${options.t('approvals.detail.taxCode')}: ${buyerTaxCode}` : null,
    totalText: formatMoney(detail.total, detail.currency, options.locale),
    visibleLines: linesToShow.map((line) => ({
      lineNo: line.lineNo,
      text: `${line.lineNo}. ${line.description}: ${formatMoney(line.amount, detail.currency, options.locale)}`,
    })),
    showAllLinesLabel:
      !options.showAllLines && detail.lines.length > options.initialLinesPreview
        ? options.t('approvals.detail.showAllLines', { count: String(detail.lines.length) })
        : null,
  };
}
