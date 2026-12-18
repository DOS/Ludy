import re

with open('apps/app/src/i18n/messages/en.ts', 'r', encoding='utf-8') as f:
    en_content = f.read()

retainer_en = """
    retainerAdvisor: {
      triggerBtn: 'Ask {gm} to review retainers',
      title: '{gm} Retainer health & renewal advisor',
      subtitle: 'Read-only summary of retainer hours burn, over-cap risks, and upcoming contract renewals across active retainers in your scope.',
      badgeAi: '{gm} AI',
      badgeDeterministic: 'Deterministic',
      taintedNotice: 'Summary drafted by {gm} from live retainer metrics for human review only. No cycles, invoices, or renewals were created.',
      stateOff: 'AI is off; {gm} is showing a deterministic retainer summary built directly from live cycle metrics.',
      statePaused: 'Project AI is paused; showing the deterministic retainer summary without AI.',
      stateForbidden: 'Viewer accounts receive the deterministic retainer summary without spending AI budget.',
      stateBudget: 'Monthly AI budget is exhausted; showing the deterministic retainer summary.',
      stateBusy: 'Recent request limit reached; showing the deterministic retainer summary.',
      stateUnavailable: '{gm} is temporarily unavailable; switched to the deterministic summary from live retainer metrics.',
      stateEmpty: 'No active retainer projects are currently configured in your visible scope.',
      kpiActiveRetainers: 'Active retainers',
      kpiOverCap: 'Over 100% cap',
      kpiWarningCap: 'At least 80% cap',
      kpiRenewalDue: 'Renewal due',
      summaryHeading: 'Key retainer highlights',
      projectsHeading: 'Active retainer projects in scope',
      scrollRegionLabel: 'Retainer health and renewal advisor details',
      privateNotice: 'This summary only counts projects visible to you, including private projects in your scope.',
      riskHoursCapOver: 'Over 100% cap',
      riskHoursCapWarning: 'Near 80% cap',
      riskRenewalExpired: 'Renewal expired',
      riskRenewalUrgent: 'Renewal <= 7d',
      riskRenewalUpcoming: 'Renewal <= 30d',
      riskCycleUnmaterialized: 'Cycle not rolled over',
      projectHoursWithCap: 'Used {used}/{cap} h ({pct}%)',
      projectHoursNoCap: 'Used {used} h (no cap)',
      projectOverage: '{overage} h over cap',
      projectRenewalOn: 'Renews {date}',
      projectRenewalDue: 'Renews {date} ({days}d)',
      projectRenewalOverdue: 'Renewal expired {date}',
      openProjectLink: 'Open project',
      openProjectAria: 'Open project {name} to review retainer metrics',
      refreshBtn: 'Refresh',
      copyBtn: 'Copy summary',
      copiedStatus: 'Copied retainer advisor summary.',
      copyUnsupported: 'Clipboard copy is not available in this browser.',
      emptyAllHealthy: 'All active retainer projects in your scope are well within their hours cap and have no upcoming renewals.',
    },
"""

en_content = en_content.replace("emptyAllHealthy: 'All managed billable milestones are currently on schedule for acceptance and collection.',\n    },", "emptyAllHealthy: 'All managed billable milestones are currently on schedule for acceptance and collection.',\n    }," + retainer_en)

with open('apps/app/src/i18n/messages/en.ts', 'w', encoding='utf-8') as f:
    f.write(en_content)


with open('apps/app/src/i18n/messages/vi.ts', 'r', encoding='utf-8') as f:
    vi_content = f.read()

retainer_vi = """
    retainerAdvisor: {
      triggerBtn: 'Hỏi {gm} đánh giá gói định kỳ',
      title: '{gm} Đánh giá tỷ lệ dùng gói định kỳ & hạn gia hạn',
      subtitle: 'Tóm tắt tình hình sử dụng quỹ giờ, rủi ro vượt trần và lịch gia hạn hợp đồng của các dự án gói định kỳ trong phạm vi quản lý.',
      badgeAi: '{gm} AI',
      badgeDeterministic: 'Cố định',
      taintedNotice: '{gm} nháp bản tóm tắt này từ số liệu gói định kỳ thực tế để bạn đọc. Vy chưa tạo kỳ mới, hóa đơn hay hợp đồng nào.',
      stateOff: 'AI đang tắt; {gm} hiển thị bản tóm tắt cố định lấy trực tiếp từ hệ thống.',
      statePaused: 'AI Dự án đang tạm ngưng; hiển thị bản tóm tắt cố định không dùng AI.',
      stateForbidden: 'Tài khoản người xem chỉ nhận bản tóm tắt cố định để không làm tốn dự toán AI.',
      stateBudget: 'Dự toán AI tháng này đã cạn; hiển thị bản tóm tắt cố định.',
      stateBusy: 'Hệ thống đang quá tải yêu cầu; hiển thị bản tóm tắt cố định.',
      stateUnavailable: '{gm} đang tạm thời gián đoạn; đã chuyển sang bản tóm tắt cố định từ số liệu hệ thống.',
      stateEmpty: 'Hiện không có dự án gói định kỳ nào đang hoạt động trong phạm vi của bạn.',
      kpiActiveRetainers: 'Gói đang chạy',
      kpiOverCap: 'Vượt trần 100%',
      kpiWarningCap: 'Từ 80% trần',
      kpiRenewalDue: 'Sắp gia hạn',
      summaryHeading: 'Điểm chính về các gói định kỳ',
      projectsHeading: 'Các dự án gói định kỳ trong phạm vi',
      scrollRegionLabel: 'Nội dung chi tiết đánh giá quỹ giờ và gia hạn',
      privateNotice: 'Bản phân tích chỉ tính các dự án bạn quản lý, bao gồm cả dự án riêng tư trong phạm vi của bạn.',
      riskHoursCapOver: 'Vượt 100% trần',
      riskHoursCapWarning: 'Sắp chạm 80%',
      riskRenewalExpired: 'Quá hạn gia hạn',
      riskRenewalUrgent: 'Gia hạn <= 7 ngày',
      riskRenewalUpcoming: 'Gia hạn <= 30 ngày',
      riskCycleUnmaterialized: 'Kỳ chưa kết chuyển',
      projectHoursWithCap: 'Đã dùng {used}/{cap} h ({pct}%)',
      projectHoursNoCap: 'Đã dùng {used} h (không trần)',
      projectOverage: 'Vượt {overage} h',
      projectRenewalOn: 'Gia hạn {date}',
      projectRenewalDue: 'Gia hạn {date} (còn {days} ngày)',
      projectRenewalOverdue: 'Hết hạn {date}',
      openProjectLink: 'Mở dự án',
      openProjectAria: 'Mở dự án {name} để xem quỹ giờ và kỳ thanh toán',
      refreshBtn: 'Làm mới',
      copyBtn: 'Sao chép tóm tắt',
      copiedStatus: 'Đã sao chép bản tóm tắt gói định kỳ.',
      copyUnsupported: 'Trình duyệt không hỗ trợ sao chép tự động.',
      emptyAllHealthy: 'Tất cả dự án gói định kỳ bạn quản lý đều đang ở mức an toàn dưới trần giờ và chưa đến lịch gia hạn.',
    },
"""

vi_content = vi_content.replace("emptyAllHealthy: 'Tất cả cột mốc thanh toán bạn quản lý đều đang thu tiền đúng hạn.',\n    },", "emptyAllHealthy: 'Tất cả cột mốc thanh toán bạn quản lý đều đang thu tiền đúng hạn.',\n    }," + retainer_vi)

with open('apps/app/src/i18n/messages/vi.ts', 'w', encoding='utf-8') as f:
    f.write(vi_content)
    
print("Injected into vi.ts and en.ts!")
