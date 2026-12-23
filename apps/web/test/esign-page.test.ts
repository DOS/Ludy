// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for the Ludy eSign public landing page (/esign and /en/esign, #4605, #5109, #5583, #5677, #5731, #6278, #6745, #6870, #6980, #7056, #7093, #7616, #7783, #7848, #7879, #8000, #8051, #8117, #8141, #8191, #8234, #8284, #8325, #8403, #8470, #8499, #8551, #8585, #8633, #8695, #8932, #8967, #8993, #9035, #9647, #10085, #10382, #11453, #11984):
// enforces visual-first scannability budgets, zero developer jargon on public copy, core business coverage (Zalo, QR, VietQR, CCCD, 10 SME templates, Vy), bilingual group/visual parity, interactive hero wiring, GPU-only CSS keyframes, 4-vendor 9-row comparison, ASCII font-mono tokens, and DESIGN.md rules.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { esignEn } from '../src/content/esign-en';
import { esignVi } from '../src/content/esign-vi';
import { N } from '../src/content/roster';

const WEB_SRC = join(import.meta.dirname, '..', 'src');

const BANNED_DEV_JARGON = [
  'sign.logic_suggest',
  'sign.bulk_list_check',
  'sign.approval_brief',
  'sign.invite_draft',
  'sign.negotiation_assist',
  'sign.template_prefill',
  'sign.packet_consistency',
  'sign.addendum_draft',
  'sign.folder_suggest',
  'sign.intake_check',
  'sign.renewal_brief',
  'Slice 15',
  'Slice 16',
  'Slice 17',
  'SignCounterQrDialog',
  'prepareSignCaptureFile',
  'EnvelopeKycCard',
  'extractVietnameseIdDocumentFields',
  'idQrOrText',
  'dependencyHash',
  'capture="environment"',
  '/-/sign',
  '/api/v1/',
  'whsec_',
  'ludy_sk_',
  '{{var_key}}',
  'items.*',
  'deposit_percent',
  'decimal.js',
  '375px',
  '360px',
  'aal2',
  'SSRF',
  'AST',
  'v0.3.',
  'zalo_oa',
] as const;

describe('Ludy eSign landing page (#4605, #5109, #5583, #5677, #5731, #6278, #6745, #6870, #6980, #7056, #7093)', () => {
  it('enforces visual-first scannability budgets, zero dev jargon, and core business topics in both Vietnamese and English (#7093)', () => {
    const viSource = readFileSync(join(WEB_SRC, 'content', 'esign-vi.ts'), 'utf8');
    const enSource = readFileSync(join(WEB_SRC, 'content', 'esign-en.ts'), 'utf8');

    expect(viSource.length, 'esign-vi.ts total length budget').toBeLessThanOrEqual(17_000);
    expect(enSource.length, 'esign-en.ts total length budget').toBeLessThanOrEqual(17_000);

    expect(esignVi.groups.items).toHaveLength(6);
    expect(esignEn.groups.items).toHaveLength(6);
    expect(esignVi.fragments.templatesAndDrafting.starterKinds).toHaveLength(6);
    expect(esignEn.fragments.templatesAndDrafting.starterKinds).toHaveLength(6);

    for (const [lang, copy, source] of [
      ['vi', esignVi, viSource],
      ['en', esignEn, enSource],
    ] as const) {
      // Hero above-the-fold scannability
      expect(copy.hero.title.length, `${lang} hero.title`).toBeLessThanOrEqual(50);
      expect(copy.hero.lead.length, `${lang} hero.lead`).toBeLessThanOrEqual(120);
      expect(copy.hero.note.length, `${lang} hero.note`).toBeLessThanOrEqual(65);

      // How it works (4-step strip)
      expect(copy.how.title.length, `${lang} how.title`).toBeLessThanOrEqual(50);
      expect(copy.how.lead.length, `${lang} how.lead`).toBeLessThanOrEqual(95);
      expect(copy.how.steps).toHaveLength(4);
      for (const [i, step] of copy.how.steps.entries()) {
        expect(step.name.length, `${lang} how.steps[${i}].name`).toBeLessThanOrEqual(22);
        expect(step.body.length, `${lang} how.steps[${i}].body`).toBeLessThanOrEqual(85);
      }

      // 6 Feature Groups (2 crisp bullets each)
      expect(copy.groups.title.length, `${lang} groups.title`).toBeLessThanOrEqual(45);
      expect(copy.groups.lead.length, `${lang} groups.lead`).toBeLessThanOrEqual(120);
      for (const [i, group] of copy.groups.items.entries()) {
        expect(group.title.length, `${lang} groups[${i}].title`).toBeLessThanOrEqual(45);
        expect(group.lead.length, `${lang} groups[${i}].lead`).toBeLessThanOrEqual(95);
        expect(group.points, `${lang} groups[${i}].points`).toHaveLength(2);
        for (const [j, point] of group.points.entries()) {
          expect(point.length, `${lang} groups[${i}].points[${j}]`).toBeLessThanOrEqual(80);
        }
      }

      // Coming soon
      expect(copy.soon.items).toHaveLength(2);
      for (const [i, item] of copy.soon.items.entries()) {
        expect(item.title.length, `${lang} soon[${i}].title`).toBeLessThanOrEqual(65);
        expect(item.body.length, `${lang} soon[${i}].body`).toBeLessThanOrEqual(130);
      }

      // Coworker
      expect(copy.coworker.lead.length, `${lang} coworker.lead`).toBeLessThanOrEqual(135);
      expect(copy.coworker.does).toHaveLength(3);
      for (const [i, item] of copy.coworker.does.entries()) {
        expect(item.length, `${lang} coworker.does[${i}]`).toBeLessThanOrEqual(85);
      }
      expect(copy.coworker.doesNot).toHaveLength(3);
      for (const [i, item] of copy.coworker.doesNot.entries()) {
        expect(item.length, `${lang} coworker.doesNot[${i}]`).toBeLessThanOrEqual(85);
      }

      // Audience & FAQ
      expect(copy.audience.items).toHaveLength(3);
      for (const [i, item] of copy.audience.items.entries()) {
        expect(item.body.length, `${lang} audience[${i}].body`).toBeLessThanOrEqual(100);
      }
      expect(copy.faq.items).toHaveLength(4);
      for (const [i, item] of copy.faq.items.entries()) {
        expect(item.a.length, `${lang} faq[${i}].a`).toBeLessThanOrEqual(165);
      }

      // Zero developer jargon on public landing page
      const text = JSON.stringify(copy);
      for (const banned of BANNED_DEV_JARGON) {
        expect(text, `${lang} JSON must not contain dev jargon "${banned}"`).not.toContain(banned);
        expect(source, `${lang} source must not contain dev jargon "${banned}"`).not.toContain(banned);
      }

      // Core business topics remain covered in plain human language
      for (const topic of ['Zalo', 'QR', 'VietQR', 'CCCD', '6', N.gm, 'SHA-256', 'PAdES-LTV']) {
        expect(text, `${lang} missing core topic "${topic}"`).toContain(topic);
      }

      // Live v0.3.34 eSign packages: Folders/Starred, Guided Signing & 2-step form, Renewal & VietQR Deposit Radar (#7616)
      // Live Wave 2 eSign packages (#7783): Viewed status & 1-tap Zalo reminder, saved signer directory & 1-click duplicate (#7722),
      // interactive pricing table -> VAT & dynamic VietQR (#7723), reusable clause snippets (#7731), 2-step PDF form + Vy field suggest (#7736).
      // Live Wave 3 eSign packages (#7848): saved signature/stamp cleanup & 1-tap countersign (#7784), supporting document checklist (#7785),
      // conversion pulse + stuck >48h filter + 1-tap Zalo nudge (#7786), signed pricing table -> 1-click Finance draft invoice + payment memo (#7787).
      // Live Wave 4 eSign packages (#7879): zero-login public QR document verification, 1-click post-seal Ludy Projects kickoff with Vy task draft,
      // Zalo-first signer passcode PIN protection, multi-installment VietQR payment schedule & per-milestone QR, external paper-signed contract archive in Contract Vault.
      // Live Wave 5-7 eSign packages (#8000): automated VietQR installment reminders, 1-click renewal addendum, bulk paper-signed PDF archive, post-seal QR Zalo receipt,
      // auto-rotating 5-min counter QR, portfolio VietQR receivables & accountant CSV, counterparty contract lineage, 9 Vietnamese SME starter templates + value/VAT playbook check,
      // zero-login customer status portal, signer progress tracking & auto-pause reminders, quote-to-installment presets, deterministic VND approval threshold rules.
      // Live Wave 8-9 eSign packages (#8051): multi-party page-by-page initials, 1-click acceptance & liquidation drafts, quarterly .xlsx/PDF receivables export,
      // custom Zalo/Email reminder templates per contract type, multi-installment combined Finance draft invoice, 1-click customer handover ZIP, obligation task reminders.
      // Live Wave 10-11 eSign packages (#8117): fast lazy multi-page PDF rendering with fit-width & page-jump, counter kiosk sequential multi-contract signing queue,
      // live missing-required-fields inline guard & 1-tap jump, 5 ready-to-use multi-file SME contract bundles, clone contract for new counterparty preserving field layout,
      // instant CRM company/MST/address/legal-rep autofill, filter & track pending signing progress by responsible staff.
      // Live Wave 12 eSign packages (#8141): client-side ceremony draft autosave & 1-tap restore (#8118), pre-submit filled draft review & watermarked unsealed preview download (#8119),
      // mobile compact reader mode with Vietnamese diacritic-insensitive text search & adjustable font size (#8120).
      // Live Wave 13 eSign packages (#8191): mobile 3-line plain-language pre-sign summary card (#8142), Vietnam business-hours send advisor & .ics calendar reminder queue (#8143),
      // completion-rate & turnaround analytics by staff and template with UTF-8 CSV export (#8144).
      // Live Wave 14 eSign packages (#8234): post-sign fiscal-quarter folder presets (Q1-Q4), bulk filing & archive CSV (#8192),
      // structured renewal & addendum old-vs-new commercial terms comparator (#8193), quarterly Q1-Q4 accounting completeness scorecard, handover CSV & printable A4 minutes (#8194).
      // Live Wave 15 eSign packages (#8284): offline printable counter, branch & campaign A5/A4/2-up/4-up QR standee kit (#8235),
      // pre-send readiness checklist & Vietnam phone/10-or-13-digit tax ID (MST) validator (#8236), overdue VietQR deposit & installment aging queue with 1-tap Zalo/SMS reminder copy (#8237).
      // Live Wave 16 eSign packages (#8325): counterparty contract dossier with per-currency dues rollup, CSV & printable summary (#8285),
      // Vietnam SME industry packet presets & 1-tap multi-doc bundle (#8286), bulk send progress roster by branch/status with print/CSV attendance & group reminder copy (#8287).
      // Live Wave 17 eSign packages (#8403): renewal & recurring fee calendar by month/quarter with 1-tap Zalo/SMS reminder copy & optional Vy renewals/deposits brief (#8326),
      // completed contract 1-page verification sheet print, Zalo/email handoff copy & optional Vy handoff note draft (#8327).
      // Live Wave 18 eSign packages (#8470): save a sent contract as a reusable template (#8404), weekly team digest per staff copied for Zalo (#8405),
      // Vietnamese/English switch on the public signing pages (#8406).
      // Live Wave 19 eSign packages (#8499): contract number register with next-number suggestion, duplicate and gap check and accountant CSV (#8473),
      // closed-contract recovery queue (declined, expired, voided in 30/90 days, value per currency) with a copy-only Vy re-engagement draft (#8472).
      // Live Wave 20 eSign packages (#8551): expiring signing links with batch +3/+7 day extend and a copy-only Zalo nudge (#8501),
      // template library tidy-up for unused, low-completion and near-duplicate templates (#8502).
      // Live Wave 21 eSign package (#8585): scheduled send (send later in Vietnam time up to 60 days ahead, 1-tap business-hours slot suggested by Vy,
      // cancel or reschedule before send, and background sweep re-checking content and pre-send approval; #8503 / PR #8560).
      // Live Wave 22 eSign packages (#8633): scheduled-send dispatch queue with single/batch reschedule, cancel to draft, send now and copy-only Zalo heads-up (#8586 / PR #8592),
      // and sender-side signer dry-run simulator as Signer/Approver/CC on desktop and 375 px phone in VI/EN for conditional fields, Decimal formulas/pricing and VietQR in browser memory with Vy flow check (#8587 / PR #8591).
      // Live Wave 23 eSign packages (#8695): collected signer form & pricing responses table + formula-safe UTF-8 CSV export across completed direct link, public hub, bulk send, template and folder contracts with deterministic + Vy tax ID / total outlier hygiene (#8634 / PR #8643),
      // and 1-click template clone & variant builder preserving multi-doc .docx merge vars, roles and conditional/formula fields without touching live direct/hub links, plus optional Vy variant field suggestions (#8635 / PR #8649).
      // Live Wave 25 eSign UX Overhaul (#8932): Calm 4-tier Home Dashboard + eSign sidebar shortcuts (Slice 86, #8762 / PR #8771),
      // full-screen 3-pane Prepare Studio with direct drag-drop onto PDF, Undo/Redo, alignment snapping & page thumbnails (Slice 87, #8763 / PR #8772),
      // and 2-step draft setup wizard & 1-click Self-Sign flow (Slice 88, #8764 / PR #8813).
      // Wave 26 eSign UX upgrades (#8967): Full-screen 3-pane Template Prepare Studio with role-colored tiles, 1-click Preview & AI-off parity (Slice 89, #8933 / PR #8941),
      // calm sent-envelope detail overview (visual signer timeline, deadline badge, 1-tap Zalo remind/copy link/extend/download PDF & evidence) & mobile ceremony polish (44 px touch targets, safe-area dock; Slice 90, #8934 / PR #8940).
      // Wave 27 eSign UX upgrades (#8993): Visual side-by-side 8-block SHA-256 fingerprint comparison & 1-click printable/copyable verification proof card with 0 file bytes leaving browser (Slice 91, #8968 / PR #8976),
      // and instant Vietnamese diacritic-aware template search, compact 1-row quick filter chips & deterministic sorting on /sign/templates (Slice 92, #8969 / PR #8975).
      // Wave 28 eSign UX upgrades (#9035): Grouped eSign Settings Hub (3 task sections) & 5-point workspace readiness checklist (X/5) with 1-click setup jumps (Slice 93, #8994 / PR #8999),
      // and calm Bulk Send progress overview (1-glance progress bar & 1-click Failed/Waiting filter jumps) + Public Direct Link / Self-Service Template Hub instant accent-free search & 44 px mobile touch targets (Slice 94, #8995 / PR #9000).
      // Wave 33 eSign upgrades (#9647): Auto-fill Contact Info fields & Sender Pre-Fill (Slice 96, #9614 / PR #9625),
      // pre-send PDF page rotate/delete/reorder & 1-20 photo-to-PDF A4 conversion (Slice 97, #9615 / PR #9629),
      // and per-field input validation (VN MST, 12-digit CCCD, VN Phone, Email) & inline image embedding on PDF pages (Slice 98, #9616 / PR #9630).
      // Wave 34 eSign upgrades (#10085): Interactive pricing table mandatory/optional multi-select rows, descriptions, unit labels, qty bounds & pre-VAT discounts feeding VietQR/Tingee (Slice 99, #9928 / PR #9939, Gap A9),
      // and zero-dependency iframe Embedded Signing SDK (strict per-org HTTPS allowlist) + opt-in REST API send with MFA step-up excluding HR contracts & meeting minutes (Slice 100, #9929 / #9930 / PR #9973, Gap A7).
      // Wave 35 eSign upgrades (#10382): Direct PDF, .docx & Google Docs import from Google Drive via ADR-0025 narrow drive.file Google Picker (Slice 101, #10245 / PR #10263, Gap A6),
      // and opt-in BYO Zalo OA ZNS & SMS OTP / signer push delivery with monthly cost caps, encrypted credentials, strict HR & meeting minutes exclusion, and $0 self-host default (Slice 102, #10246 / PR #10254 + #10247 / PR #10273, Gap A10).
      // Wave 37 & MISA Open API upgrades (#11453, LIVE on Production 830b57fc6a): 10 built-in offline Vietnam SME starter templates + metered Vy variable pre-fill check (Wave 37A-1, #11263 / PR #11269),
      // opt-in open-standard External Template Catalog adapter ready for luat.app (Wave 37A-2, #11284 / PR #11296),
      // self-service Intake-to-Sign direct link (Wave 37B, #11264 / PR #11270),
      // privacy-preserving page-by-page signer engagement telemetry + metered Vy follow-up guidance (Wave 37C, #11285 / PR #11292 + #11311),
      // and opt-in BYO PDF Document Sealing (PKCS#12 / CSC Cloud HSM for Adobe AATL green tick) + official MISA Developer Open API gateway (#10962 / PR #10964) & MISA eSign 2FA OTP 122 (Wave 37D, #11286 / PR #11310).
      // Wave 38 upgrades (#11984, merged to dev, ready-for-prod): Developer Embed & Webhook Verification Kit (Wave 38A, Slice 107, #11870 / PR #11917),
      // pre-signing counterparty clause change-request thread without declining + 1-click Revise & Resend + metered Vy Playbook summary (Wave 38B, Slice 108, #11871 / PR #11926),
      // Bulk Send Operations Console with per-recipient status, 1-click Retry Failed Only, Cancel Remaining Pending, formula-safe CSV & metered Vy anomaly summary (Wave 38C, Slice 109, #11872 / PR #11916),
      // Vietnam Signer Trust Upgrade with deterministic purpose-bound watermarked CCCD/ID Audit PDF, public signing reassurance badge & metered sender-side Vy CCCD/MST check excluding HR & meetings (Wave 38D, Slice 110, #11873 / PR #11919),
      // and Wave 37 375 px mobile QA polish + MISA Developer live-signing runbook (Wave 38E, Slice 111, #11874 / PR #11915).
      const packageMarkers =
        lang === 'vi'
          ? [
              'thư mục',
              'gắn sao',
              'Ký dẫn đường',
              'form 2 bước',
              'Radar gia hạn',
              'tóm tắt 3 dòng',
              'trạng thái đã xem',
              'nhắc ký Zalo 1 chạm',
              'Danh bạ người ký',
              'nhân bản',
              'Bảng giá tương tác',
              'VietQR cọc động',
              'kho điều khoản',
              'PDF form 2 bước',
              'Làm sạch nền ảnh chữ ký',
              'đối ký 1 chạm',
              'giấy tờ đính kèm',
              'Nhịp chuyển đổi ký',
              'lọc kẹt >48h',
              'nháp hoá đơn 1 chạm',
              'ghi chú thanh toán',
              'Xác minh QR không cần đăng nhập',
              'mở Ludy Projects 1 chạm',
              'nháp việc Ludy Projects',
              'Zalo PIN',
              'lịch thu VietQR nhiều đợt',
              'QR từng mốc',
              'lưu hợp đồng ký giấy vào Kho',
              'nhắc thu VietQR tự động',
              'phụ lục gia hạn',
              'Lưu lô PDF ký giấy',
              'biên nhận QR Zalo sau ký',
              'Màn hình quầy đổi QR 5 phút',
              'công nợ VietQR',
              'CSV kế toán',
              'chuỗi hợp đồng theo đối tác',
              '10 mẫu SME',
              'kiểm giá trị/VAT',
              'cổng tra cứu khách',
              'tiến độ người ký & tự dừng nhắc',
              'Mốc cọc từ báo giá',
              'ngưỡng duyệt VND',
              'ký nháy mọi trang nhiều bên',
              'biên bản nghiệm thu & thanh lý 1 chạm',
              'xuất quý .xlsx/PDF',
              'mẫu nhắc Zalo/Email theo loại',
              'gộp nhiều đợt thành 1 hoá đơn',
              'gói bàn giao khách .zip',
              'tạo việc nhắc nghĩa vụ lên Công việc',
              'tải nhanh PDF nhiều trang',
              'hàng đợi ký quầy',
              'báo ô thiếu & nhảy 1 chạm',
              '5 bộ hồ sơ SME nhiều tệp',
              'nhân bản đổi đối tác',
              'tự điền MST từ CRM',
              'lọc tiến độ theo nhân viên',
              'lưu nháp & khôi phục 1 chạm',
              'xem lại & tải bản xem trước',
              'đọc gọn chỉnh cỡ chữ, tìm không dấu',
              'tóm tắt 3 dòng trước ký',
              'gợi ý gửi giờ hành chính VN & lịch nhắc .ics',
              'tỷ lệ & tốc độ ký theo nhân viên/mẫu (CSV UTF-8)',
              'thư mục Q1-Q4 1 chạm, xếp lô & CSV Kho',
              'So sánh cũ-mới (giá trị, ngày/hở hạn, cọc/TK, đợt)',
              'bảng điểm hồ sơ Q1-Q4, CSV & in biên bản bàn giao A4',
              'in standee QR A5/A4/2-up/4-up',
              'kiểm tra trước gửi (SĐT VN, MST 10/13 số)',
              'hàng đợi cọc quá hạn theo nhóm ngày & sao chép nhắc Zalo/SMS',
              'Hồ sơ đối tác (công nợ theo tiền tệ, CSV & bản in)',
              'Gói hồ sơ theo ngành, tạo bộ nhiều tệp 1 chạm',
              'tiến độ gửi lô theo chi nhánh/trạng thái, in/CSV điểm danh & chép lời nhắc nhóm',
              'Lịch gia hạn, nhắc Zalo/SMS 1 chạm',
              'Lịch gia hạn & phí định kỳ theo tháng/quý',
              'in phiếu xác minh 1 trang',
              'chép tin bàn giao Zalo/email',
              'hồ sơ đối tác, gia hạn & cọc',
              'lời mời, nhắc nhóm, bàn giao',
              'lưu hợp đồng đã gửi thành mẫu',
              'Bản tin tuần theo nhân viên chép Zalo',
              'chọn tiếng Việt/Anh',
              'Sổ số hợp đồng: gợi ý số tiếp theo, báo trùng/bỏ số & CSV cho kế toán',
              'Hợp đồng cần liên hệ lại: từ chối, hết hạn, hủy 30/90 ngày, giá trị theo tiền tệ',
              'tin liên hệ lại',
              'Link ký sắp hết hạn: gia hạn +3/+7 ngày theo lô',
              'dọn mẫu không dùng, ít ký, trùng tên',
              'nhắc hạn ký',
              'hàng đợi hẹn gửi',
              'Hàng đợi hẹn gửi giờ VN (60 ngày): đổi giờ, hủy về nháp, gửi ngay lẻ/lô & chép báo trước Zalo',
              'báo trước Zalo (chép)',
              'Gợi ý giờ hành chính 1 chạm',
              'đến giờ hẹn tự rà lại nội dung & duyệt trước khi gửi',
              'bạn xác nhận mọi áp dụng, lịch hẹn gửi & lần gửi',
              'tự hẹn gửi',
              'Xem thử góc nhìn người ký trước gửi',
              'Xem thử Người ký/Duyệt/CC (máy tính & điện thoại 375 px, Việt/Anh)',
              'ô điều kiện, công thức, bảng giá & thẻ cọc VietQR ngay trên trình duyệt',
              'rà luồng xem thử',
              'Bảng câu trả lời & bảng giá đã ký',
              'Bảng câu trả lời biểu mẫu/bảng giá & CSV UTF-8 an toàn công thức (link trực tiếp, cổng mẫu, gửi lô, mẫu, thư mục; tự rà MST/lệch tổng)',
              'tạo biến thể mẫu 1 chạm',
              'Nhân bản biến thể mẫu 1 chạm (giữ biến .docx nhiều tệp, vai trò, ô điều kiện/công thức, tách riêng link ký & cổng mẫu)',
              'MST/lệch tổng & ô biến thể',
              'Không tự thêm ô',
              'Trang chủ 4 tầng gọn & lối tắt thanh bên',
              'Studio 3 cột kéo thả ô lên PDF (Hoàn tác/Làm lại, căn lề & ảnh trang)',
              'cho cả hồ sơ & mẫu (ô màu theo vai trò, xem thử 1 chạm, đủ khi tắt AI)',
              'Soạn 2 bước & Tự ký 1 chạm',
              'Chi tiết hồ sơ đã gửi gọn: dòng thời gian người ký, nhãn hạn ký & 1 chạm nhắc Zalo, chép link, gia hạn, tải PDF & gói chứng cứ',
              'Ký di động mượt: nút chạm 44 px & thanh đáy an toàn',
              'So sánh dấu vân tay SHA-256 8 cụm trực quan & thẻ chứng nhận xác minh in/chép 1 chạm (0 byte tệp rời trình duyệt)',
              'Tìm mẫu tức thì không dấu, bộ lọc nhanh 1 hàng & sắp xếp chuẩn',
              'Trung tâm Cài đặt 3 nhóm việc & bảng kiểm sẵn sàng 5 mục (X/5) nhảy 1 chạm tới mục chưa cấu hình',
              'Tổng quan gửi lô gọn: thanh tiến độ 1 nhìn & lọc 1 chạm Lỗi/Chờ ký',
              'Link ký trực tiếp & cổng mẫu tự ký tìm không dấu tức thì, nút chạm 44 px',
              'Ô liên hệ tự điền (Họ tên, Email, Công ty, Chức danh, SĐT) & Người gửi tự điền sẵn trước khi gửi',
              'Xoay/xóa/đổi thứ tự trang PDF & gộp 1-20 ảnh chụp thành PDF A4',
              'Kiểm tra định dạng ô (MST, CCCD 12 số, SĐT VN, Email) & chèn ảnh trực tiếp lên trang PDF',
              'Bảng giá tương tác có dòng bắt buộc/tùy chọn nhiều mục (mô tả, đơn vị, giới hạn SL, chiết khấu trước VAT) tính lại chuẩn máy chủ vào cọc VietQR/Tingee',
              'SDK nhúng ký iframe không phụ thuộc (danh sách tên miền HTTPS riêng; trang ký mặc định chặn nhúng) & REST API gửi bật riêng (MFA mới, trừ hồ sơ HR & họp)',
              'Nhập trực tiếp PDF, .docx & Google Docs từ Google Drive qua Google Picker phạm vi hẹp (chỉ tệp bạn chọn, không mở rộng quyền Drive)',
              'Tùy chọn tự cắm Zalo OA ZNS & SMS OTP/nhắc ký có trần chi phí tháng & mã hóa khóa (tắt mặc định giữ tự host 0 đ, trừ hồ sơ HR & họp)',
              `10 mẫu SME Việt Nam ngoại tuyến (tự host 0 đ, không phụ thuộc bên ngoài) kèm ${N.gm} rà điền biến`,
              'Kho mẫu ngoài chuẩn mở bật tùy chọn sẵn sàng nối luat.app (tải mẫu trắng & biến về Ludy, giữ 100% hợp đồng và dữ liệu khách trong Ludy)',
              'Link trực tiếp tự nhập thông tin sang ký 1 luồng (khách điền biểu mẫu vào biến mẫu và ký ngay)',
              `Thống kê mức độ đọc từng trang của người ký tôn trọng quyền riêng tư (không mã theo dõi bên thứ ba) kèm ${N.gm} gợi ý nhắc ký`,
              'Tùy chọn tự mang chứng thư niêm phong PDF (PKCS#12 hoặc CSC Cloud HSM đạt dấu tích xanh Adobe AATL, giữ mặc định tự ký SHA-256 0 đ)',
              'Cổng MISA Developer Open API (developer.misa.vn/apis) & MISA eSign 2FA OTP (122) cùng VNPT SmartCA, Viettel MySign đã dựng sẵn adapter (kích hoạt CA thật chờ đối tác & pháp lý; Ludy không phải CA/CeCA)',
              'Bộ công cụ nhúng cho lập trình viên (hàm postMessage kiểm tra nguồn, xác minh chữ ký HMAC thời gian hằng & hướng dẫn sao chép nhanh 1 chạm trong Cài đặt)',
              `Luồng đề nghị sửa điều khoản trước khi ký ngay trên trang ký mà không cần từ chối hồ sơ, nút Sửa & Gửi lại 1 chạm & ${N.gm} tóm tắt theo sổ tay`,
              `Bảng điều hành gửi lô: trạng thái từng người nhận, 1 chạm Gửi lại riêng người lỗi, Hủy người còn chờ, CSV an toàn công thức & ${N.gm} tóm tắt bất thường`,
              'Nhãn giải thích bảo vệ giấy tờ tùy thân song ngữ Việt/Anh ngay trên trang ký công khai',
              `Tự đóng dấu chìm mục đích lên ảnh CCCD/giấy tờ trong PDF hồ sơ kiểm toán ZIP (0 đ tự host) & ${N.gm} rà lệch CCCD/MST phía người gửi (trừ hồ sơ HR & họp)`,
            ]
          : [
              'Folders',
              'Starred',
              'Guided signing',
              '2-step',
              'Deposit Radar',
              '3-line',
              'Viewed status',
              '1-tap Zalo reminder',
              'Signer directory',
              '1-click duplicate',
              'Interactive pricing table',
              'Dynamic 36-bank VietQR',
              'clause snippets',
              '2-step PDF',
              'Signature & stamp photo cleanup',
              '1-tap countersign',
              'document checklist',
              'Conversion pulse',
              'stuck >48h filter',
              '1-click Finance draft invoice',
              'payment memos',
              'Zero-login public QR verification',
              '1-click Ludy Projects kickoff',
              'drafts Projects tasks',
              'Zalo PIN',
              'multi-installment',
              'per-milestone QR',
              'paper-signed contract archive',
              'Auto VietQR installment reminders',
              '1-click renewal addendum',
              'Bulk paper-signed PDF archive',
              'post-seal QR Zalo receipt',
              'Screen QR rotates 5 min',
              'VietQR receivables',
              'accountant CSV',
              'counterparty lineage',
              '10 SME templates',
              'value/VAT',
              'zero-login customer status portal',
              'signer progress auto-pause',
              'Quote-to-installment presets',
              'VND approval threshold rules',
              'multi-party page initials',
              '1-click acceptance & liquidation',
              'quarterly .xlsx/PDF export',
              'custom Zalo/Email reminder templates',
              'Combined multi-installment invoice',
              '1-click handover ZIP',
              'obligation task reminders',
              'fast multi-page PDF',
              'counter kiosk queue',
              'missing-field jump',
              '5 multi-file SME bundles',
              'clone for new counterparty',
              'CRM tax ID autofill',
              'filter progress by staff',
              'draft autosave & 1-tap restore',
              'pre-sign review & preview download',
              'compact reader (font size & accent-free search)',
              '3-line pre-sign summary',
              'Vietnam business-hours send advisor & .ics',
              'completion & speed analytics by staff/template (UTF-8 CSV)',
              'Q1-Q4 folder presets, bulk filing & archive CSV',
              'Old-vs-new diff (value, dates, deposit, installments)',
              'Q1-Q4 accounting scorecard, handover CSV & printable A4 minutes',
              'offline printable A5/A4/2-up/4-up QR standees',
              'pre-send readiness (VN phone, 10/13-digit tax ID)',
              'overdue aging queue & 1-tap Zalo/SMS copy',
              'Partner dossier (dues by currency, CSV & print)',
              'Industry packet presets, 1-tap multi-doc bundle',
              'bulk send roster by branch/status, print/CSV & copy group reminder',
              'Renewal calendar, 1-tap Zalo/SMS',
              'Renewals & recurring fees by month/quarter',
              'print 1-page verification sheet',
              'Zalo/email handoff copy',
              'renewals & deposits',
              'invite, group & handoff drafts',
              'save a sent contract as one',
              'weekly staff digest for Zalo',
              'VI/EN switch',
              'Contract number register: next number, duplicate & gap check, accountant CSV',
              'Recovery queue: declined, expired or voided in 30/90 days, value per currency',
              'win-back texts',
              'Expiring signing links: batch extend +3/+7 days',
              'tidy unused/duplicate templates',
              'link nudges',
              'scheduled queue',
              'VN scheduled queue (60d): 1/batch reschedule, cancel to draft, send now & copy Zalo heads-up',
              'copy-only Zalo heads-up',
              '1-tap business-hours slot',
              'scheduled sends re-check content & pre-send approval',
              'you confirm every apply, schedule & send',
              'schedules',
              'Dry-run as signer before send',
              'Preview as Signer/Approver/CC on desktop & 375 px phone (VI/EN)',
              'test conditional fields, decimal formulas/pricing & VietQR cards in-browser',
              'checks dry-run logic',
              'signed response table/CSV',
              'Collected form/pricing responses table & formula-safe UTF-8 CSV across direct link, hub, bulk, template & folder contracts (built-in tax ID & total outlier check)',
              '1-click acceptance & liquidation, variants',
              '1-click template variant clone (keeps multi-doc .docx merge vars, roles & conditional/formula fields without touching live direct/hub links)',
              'tax ID/totals & variant fields',
              'Never auto-adds fields',
              'Calm 4-tier Home & sidebar shortcuts',
              'Full-screen 3-pane Prepare Studio (drag-drop on PDF, Undo/Redo, snapping & page thumbnails)',
              'for drafts & templates (role-colored tiles, 1-click Preview, AI-off parity)',
              '2-step setup & 1-click Self-Sign',
              'Calm sent-envelope detail: visual signer timeline, deadline badge & 1-tap Zalo remind, copy link, extend expiry, download PDF & evidence bundle',
              'Polished mobile ceremony: 44 px touch targets & safe-area dock',
              'Visual 8-block SHA-256 fingerprint comparison & 1-click printable/copyable verification proof card (0 file bytes leave browser)',
              'Instant diacritic-aware template search, 1-row filter chips & deterministic sort',
              'Grouped Settings Hub (3 task sections) & 5-point readiness checklist (X/5) with 1-click setup jumps',
              'Calm bulk send overview: 1-glance progress bar & 1-click Failed/Waiting filter jumps',
              'Public direct link & template hub: instant accent-free search & 44 px mobile targets',
              'Auto-fill Contact Info fields (Full Name, Email, Company, Title, Phone) & Sender Pre-Fill before send',
              'Pre-send PDF page rotate/delete/reorder & 1-20 photo-to-PDF A4 conversion',
              'Per-field validation (VN MST, 12-digit CCCD, VN Phone, Email) & inline image on PDF pages',
              'Interactive pricing table: mandatory/optional multi-select rows (desc, unit, qty bounds, pre-VAT discount) live server-recalculated into VietQR/Tingee',
              'Zero-dependency iframe Embedded Signing SDK (per-org HTTPS allowlist; default blocks framing) & opt-in REST API send (owner/admin + MFA, no HR/meetings)',
              'Direct PDF, .docx & Google Docs import from Google Drive via narrow Google Picker (selected files only, zero broad Drive scopes)',
              'Opt-in BYO Zalo OA ZNS & SMS OTP/push delivery with monthly cost caps & encrypted keys (off by default for zero-cost self-host, no HR/meetings)',
              `10 built-in offline Vietnam SME starter templates (zero-cost AGPL self-host, zero external dependency) with metered ${N.gm} variable pre-fill check`,
              'Opt-in open-standard External Template Catalog adapter ready for luat.app (fetches blank templates & variables into Ludy while keeping 100% customer contracts and PII inside Ludy)',
              'Self-service Intake-to-Sign direct link (public form fills template variables and enters signing in one flow)',
              `Privacy-preserving page-by-page signer engagement telemetry (zero third-party tracking scripts) with metered ${N.gm} follow-up guidance`,
              'Opt-in Bring-Your-Own PDF Document Sealing (PKCS#12 or CSC Cloud HSM for Adobe AATL green tick; zero-cost self-signed SHA-256 seal stays default)',
              'MISA Developer Open API gateway (developer.misa.vn/apis) & MISA eSign 2FA OTP (122) adapters built alongside VNPT SmartCA and Viettel MySign (live CA activation awaits partner & legal sign-off; Ludy is not a licensed CA or CeCA)',
              'Developer Embed & Webhook Verification Kit (origin-checked postMessage helper, constant-time HMAC verifier & 1-click Settings quickstart)',
              `Pre-signing counterparty clause change-request thread without declining, 1-click Revise & Resend & metered ${N.gm} Playbook summary`,
              `Bulk Send Operations Console: per-recipient status, 1-click Retry Failed Only, Cancel Remaining Pending, formula-safe CSV & metered ${N.gm} anomaly summary`,
              'Bilingual VI/EN signer privacy reassurance badge on the public signing page',
              `Deterministic purpose-bound watermarked CCCD/ID Audit PDF in dossier ZIP (zero-cost self-host) & metered sender-side ${N.gm} CCCD/MST check (no HR/meetings)`,
            ];
      for (const marker of packageMarkers) {
        expect(text, `${lang} missing live package marker "${marker}"`).toContain(marker);
      }
      // Vy only drafts the re-engagement text (#8472): a person copies and sends it, so the page keeps the never-sends line.
      expect(copy.coworker.doesNot[0]).toContain(lang === 'vi' ? 'Không tự gửi hợp đồng hay tin nhắc' : 'Never sends envelopes/reminders');
      // Live Vietnam public CA remains gated on #62; legal FAQ and integrations must keep the pending caveat, non-CA/CeCA disclaimer, legal refs, and zero USB Token claims (#11453, #11984).
      expect(text, `${lang} landing page must not claim unsupported USB Token`).not.toMatch(/usb\s*token/i);
      expect(copy.faq.items[0]!.a).toContain(lang === 'vi' ? 'Luật 20/2023/QH15' : 'Law 20/2023/QH15');
      expect(copy.faq.items[0]!.a).toContain(lang === 'vi' ? 'Ludy không phải CA/CeCA' : 'Ludy is not a licensed CA/CeCA');
      expect(copy.faq.items[0]!.a).toContain(lang === 'vi' ? 'CA công cộng chờ duyệt đối tác' : 'live public CA awaits partner activation');
      expect(copy.soon.items[1]!.title).toContain(lang === 'vi' ? 'NĐ 337/2025' : 'Decree 337/2025');
      expect(copy.fragments.integrations.sub).toContain(lang === 'vi' ? 'chờ đối tác & pháp lý' : 'awaits partner & legal sign-off');
      expect(copy.fragments.integrations.sub).toContain(lang === 'vi' ? 'Ludy không phải CA/CeCA' : 'Ludy is not a licensed CA or CeCA');
    }
  });

  it('wires EsignInteractiveHero and all 6 visuals in esign-page.tsx without DESIGN.md violations (#7093)', () => {
    const pageSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-page.tsx'), 'utf8');
    const heroSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-interactive-hero.tsx'), 'utf8');
    const visualsSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-visuals.tsx'), 'utf8');
    const cssSource = readFileSync(join(WEB_SRC, 'app', 'globals.css'), 'utf8');

    expect(pageSource).toContain('<EsignInteractiveHero');
    for (let i = 0; i < esignVi.groups.items.length; i++) {
      expect(pageSource).toContain(`copy.groups.items[${i}]!.id`);
    }

    expect(heroSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(heroSource).toContain("'use client';");
    expect(heroSource).toContain('role="tablist"');
    expect(heroSource).toContain('role="tab"');
    expect(heroSource).toContain('ArrowRight');
    expect(heroSource).toContain('min-h-[370px]');
    expect(heroSource).toContain('min-h-11');

    for (const [name, src] of [
      ['esign-interactive-hero.tsx', heroSource],
      ['esign-visuals.tsx', visualsSource],
    ] as const) {
      expect(src, name).not.toContain('shadow-2xl');
      expect(src, name).not.toMatch(/size-(?:11|12)\b[^"]*rounded-xl|rounded-xl[^"]*size-(?:11|12)\b/);
      expect(src, name).not.toMatch(/<h[1-6]\b/);
      expect(src, name).not.toMatch(/[\u2013\u2014]/);
    }

    for (const anim of [
      'esign-draw-sig',
      'esign-stamp-drop',
      'esign-scan-beam',
      'esign-clause-sweep',
      'esign-float',
      'esign-pulse-ring',
      'esign-packet-flow',
    ]) {
      expect(cssSource, `globals.css missing .${anim}`).toContain(`.${anim}`);
    }
  });

  it('keeps every font-mono token strictly ASCII so unpreloaded JetBrains Mono subsets never download', () => {
    const ASCII_ONLY = /^[\x20-\x7E]*$/;
    for (const [lang, copy] of [
      ['vi', esignVi],
      ['en', esignEn],
    ] as const) {
      const monoTokens = [
        copy.fragments.hero.sign.vietqrCode,
        copy.fragments.hero.qr.kioskUrl,
        copy.fragments.hero.qr.cccdMask,
        copy.fragments.hero.vy.vietqrCode,
        copy.fragments.templatesAndDrafting.docxCode,
        copy.fragments.templatesAndDrafting.pdfCode,
        copy.fragments.templatesAndDrafting.vatCode,
        copy.fragments.handoffs.vietqrCode,
        copy.fragments.ceremony.qrUrl,
        copy.fragments.ceremony.cccdMask,
        copy.fragments.sealing.certCode,
        copy.fragments.obligationsAndPlaybook.lineageCode,
        ...copy.fragments.integrations.nodes.flatMap((n) => [n.code, n.meta]),
      ];
      for (const token of monoTokens) {
        expect(token, `${lang} mono token "${token}" must be pure ASCII`).toMatch(ASCII_ONLY);
      }
    }

    const heroSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-interactive-hero.tsx'), 'utf8');
    const visualsSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-visuals.tsx'), 'utf8');
    const monoExprs = [
      ...[...heroSource.matchAll(/font-mono[^>]*>\s*\{([^}]+)\}/g)].map((m) => m[1]!.trim()),
      ...[...visualsSource.matchAll(/font-mono[^>]*>\s*\{([^}]+)\}/g)].map((m) => m[1]!.trim()),
    ];
    expect(monoExprs.sort()).toEqual(
      [
        'f.cccdMask',
        'f.certCode',
        'f.docxCode',
        'f.lineageCode',
        'f.pdfCode',
        'f.qr.cccdMask',
        'f.qr.kioskUrl',
        'f.qrUrl',
        'f.sign.vietqrCode',
        'f.vatCode',
        'f.vietqrCode',
        'f.vy.vietqrCode',
        'node.code',
        'node.meta',
      ].sort(),
    );
  });

  it('keeps home eSign card and module blurb aligned with shipped Slices 2-6 (#4331, #4394, #5109)', async () => {
    const { en } = await import('../src/content/en');
    const { vi } = await import('../src/content/vi');
    expect(en.modules.sign.soon).not.toContain('reusable templates');
    expect(en.modules.sign.soon).not.toContain('direct signing links');
    expect(vi.modules.sign.soon).not.toContain('mẫu tài liệu dùng lại');
    expect(vi.modules.sign.soon).not.toContain('liên kết ký cố định');

    expect(en.modules.sign.body).toContain('.docx');
    expect(en.modules.sign.body).toContain('QR deposits');
    expect(en.modules.sign.body).toContain('QR scan-to-sign');
    expect(vi.modules.sign.body).toContain('Zalo OA');
    expect(vi.modules.sign.body).toContain('quét mã QR');
    expect(vi.modules.sign.body).toContain('1-5');

    const trustSource = readFileSync(join(WEB_SRC, 'components', 'landing', 'trust.tsx'), 'utf8');
    expect(trustSource).toContain('grid-cols-2');
    expect(trustSource).toContain('md:grid-cols-4');
    expect(trustSource).toContain('sm:text-3xl');
  });

  it('keeps homepage eSign copy free of unsupported USB Token or live public CA claims (#11516)', async () => {
    const { en } = await import('../src/content/en');
    const { vi } = await import('../src/content/vi');

    expect(JSON.stringify(vi)).not.toMatch(/usb\s*token/i);
    expect(JSON.stringify(en)).not.toMatch(/usb\s*token/i);

    const viSignCard = vi.appCards.apps.find((app) => app.key === 'sign');
    const enSignCard = en.appCards.apps.find((app) => app.key === 'sign');
    expect(viSignCard).toBeDefined();
    expect(enSignCard).toBeDefined();

    const viCardText = [viSignCard!.short, ...viSignCard!.bullets].join(' ');
    const enCardText = [enSignCard!.short, ...enSignCard!.bullets].join(' ');
    for (const claim of [/chữ ký số/i, /dấu thời gian/i, /digital certificate/i, /digital signatures/i]) {
      expect(viCardText, `vi sign card must not claim "${claim.source}" as available today`).not.toMatch(claim);
      expect(enCardText, `en sign card must not claim "${claim.source}" as available today`).not.toMatch(claim);
    }

    expect(vi.modules.sign.soonLabel).toBe(esignVi.soon.label);
    expect(vi.modules.sign.soonLabel).toBe('Sắp ra mắt');
    expect(vi.modules.sign.soon).toContain('chữ ký số công cộng Việt Nam');
    expect(vi.modules.sign.soon).toContain('MISA eSign');
    expect(vi.modules.sign.soon).not.toContain('MISA WeSign');
    expect(esignVi.soon.items[0]!.title).toContain('Chữ ký số công cộng');

    expect(en.modules.sign.soonLabel).toBe(esignEn.soon.label);
    expect(en.modules.sign.soonLabel).toBe('Coming soon');
    expect(en.modules.sign.soon).toContain('Public CA');
    expect(en.modules.sign.soon).toContain('MISA eSign');
    expect(en.modules.sign.soon).not.toContain('MISA WeSign');
    expect(esignEn.soon.items[0]!.title).toContain('Public CA');
  });

  it('includes a bilingual 4-vendor x 9-row scannable comparison section as a pure Server Component (#5209, #5677, #6278, #7056, #7093)', () => {
    expect(esignVi.comparison.vendors).toHaveLength(4);
    expect(esignEn.comparison.vendors).toHaveLength(4);
    expect(esignVi.comparison.vendors.map((v) => v.key)).toEqual(['ludy', 'documenso', 'docusign', 'misa']);
    expect(esignEn.comparison.vendors.map((v) => v.key)).toEqual(['ludy', 'documenso', 'docusign', 'misa']);

    expect(esignVi.comparison.rows).toHaveLength(9);
    expect(esignEn.comparison.rows).toHaveLength(9);
    expect(esignEn.comparison.rows.map((r) => r.id)).toEqual(esignVi.comparison.rows.map((r) => r.id));

    for (const [lang, comp] of [
      ['vi', esignVi.comparison],
      ['en', esignEn.comparison],
    ] as const) {
      expect(comp.title.length, `${lang} comparison.title`).toBeLessThanOrEqual(55);
      expect(comp.lead.length, `${lang} comparison.lead`).toBeLessThanOrEqual(110);
      expect(comp.note.length, `${lang} comparison.note`).toBeLessThanOrEqual(160);
      for (const row of comp.rows) {
        expect(row.values).toHaveLength(4);
        for (const [i, cell] of row.values.entries()) {
          expect(cell.length, `${lang} comparison.${row.id}[${i}]`).toBeLessThanOrEqual(52);
        }
      }
    }

    const pageSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-page.tsx'), 'utf8');
    expect(pageSource).toContain('comparison={<EsignComparison copy={copy.comparison} />}');

    const comparisonSource = readFileSync(join(WEB_SRC, 'components', 'apps', 'esign-comparison.tsx'), 'utf8');
    expect(comparisonSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(comparisonSource).toContain('<caption');
    expect(comparisonSource).toContain('scope="col"');
    expect(comparisonSource).toContain('scope="row"');
    expect(comparisonSource).toContain('lg:hidden');
    expect(comparisonSource).toContain('<Check');

    expect(comparisonSource).not.toContain("'use client'");
    expect(comparisonSource).not.toContain('"use client"');
    expect(comparisonSource).not.toContain('font-mono');
    expect(comparisonSource).not.toContain('shadow-2xl');
    expect(comparisonSource).not.toContain('size-11');
    expect(comparisonSource).not.toContain('size-12');
    expect(comparisonSource).not.toMatch(/[\u2013\u2014]/);
  });
});
