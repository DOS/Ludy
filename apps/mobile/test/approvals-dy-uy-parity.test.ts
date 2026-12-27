// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave F-I Dy & Uy Engage proposal approval parity on mobile: full kind coverage, typed VI/EN cards, UUID redaction, decimal money formatting, and blocking safety gates (issue #13112, Wave J5).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  buildAdsProposalCardView,
  formatAdsPlatformLabel,
} from '../src/screens/approvals/ads-format.ts';
import {
  buildEngageProposalCardView,
  formatEngageKindLabel,
  isEngageBlockingWarning,
} from '../src/screens/approvals/engage-format.ts';
import {
  ENGAGE_APPROVAL_MESSAGES_EN,
  ENGAGE_APPROVAL_MESSAGES_VI,
} from '../src/screens/approvals/i18n-engage.ts';
import {
  ENGAGE_PROPOSAL_KINDS,
  inferCoworkerKeyFromKind,
  isEngageProposalKind,
  isSupportedMobileInboxKind,
  type AdsProposalDetail,
  type InboxDetail,
} from '../src/screens/approvals/model.ts';
import { resolveInboxActionGuards } from '../src/screens/approvals/view-state.ts';

const SAMPLE_UUID = '44444444-4444-4444-8444-444444444401';
const SAMPLE_UUID_2 = '44444444-4444-4444-8444-444444444402';

function makeEngageDetail(
  kind: string,
  about: Array<{ label: string; value: string }>,
  fields: Array<{ key: string; value: string; long?: boolean }>,
  overrides: Partial<InboxDetail> = {},
): InboxDetail {
  return {
    id: SAMPLE_UUID,
    kind,
    status: 'pending',
    title: 'Proposal',
    revision: 1,
    canApprove: true,
    canEdit: false,
    canReject: true,
    approveReason: null,
    failedChecks: 0,
    warnChecks: 0,
    unclassifiedLines: 0,
    signatureStatus: null,
    extraction: null,
    payload: null,
    voucher: null,
    journalVoucher: null,
    reversal: null,
    supplierPayment: null,
    engage: {
      command: `${kind}_approved`,
      about,
      fields: fields.map((f) => ({ key: f.key, value: f.value, long: Boolean(f.long) })),
    },
    ...overrides,
  } as unknown as InboxDetail;
}

describe('Wave A-I Dy & Uy Engage proposal coverage and coworker attribution', () => {
  it('supports every Wave A-I Engage proposal kind plus worker-raised Engage kinds on mobile', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    const expectedWaveKinds = [
      'kernel.conversation_reply',
      'kernel.conversation_follow_up',
      'crm.order_payment_link_send',
      'kernel.zalo_broadcast_send',
      'kernel.party_fill_contact',
      'crm.quote_send',
      'crm.sales_order_create_direct',
      'crm.sales_order_deliver',
      'crm.booking_deposit_reminder_send',
      'crm.service_pack_renewal_send',
      'crm.group_session_waitlist_offer_send',
      'crm.gift_card_expiry_reminder_send',
      'crm.affiliate_settlement_notice_send',
      'crm.lifecycle_reminder_send',
      'crm.restock_waitlist_notice_send',
      'crm.retainer_renewal',
      'email.reply_suppress',
      'email.campaign_schedule',
      'social.occasion_pack_apply',
    ];

    expect(ENGAGE_PROPOSAL_KINDS.size).toBeGreaterThanOrEqual(48);
    for (const kind of expectedWaveKinds) {
      expect(ENGAGE_PROPOSAL_KINDS.has(kind), `ENGAGE_PROPOSAL_KINDS missing ${kind}`).toBe(true);
    }

    for (const kind of ENGAGE_PROPOSAL_KINDS) {
      expect(isEngageProposalKind(kind), `isEngageProposalKind(${kind})`).toBe(true);
      expect(isSupportedMobileInboxKind(kind), `isSupportedMobileInboxKind(${kind})`).toBe(true);

      const viLabel = formatEngageKindLabel(kind, tVi);
      const enLabel = formatEngageKindLabel(kind, tEn);
      expect(viLabel.includes('.'), `raw dotted kind in VI for ${kind}: ${viLabel}`).toBe(false);
      expect(enLabel.includes('.'), `raw dotted kind in EN for ${kind}: ${enLabel}`).toBe(false);
    }
  });

  it('attributes Dy (sales) and Uy (marketing) accurately including Wave F-I CRM and Zalo broadcast kinds', () => {
    expect(inferCoworkerKeyFromKind('crm.booking_deposit_reminder_send')).toBe('sales');
    expect(inferCoworkerKeyFromKind('crm.service_pack_renewal_send')).toBe('sales');
    expect(inferCoworkerKeyFromKind('crm.group_session_waitlist_offer_send')).toBe('sales');
    expect(inferCoworkerKeyFromKind('crm.gift_card_expiry_reminder_send')).toBe('sales');
    expect(inferCoworkerKeyFromKind('crm.affiliate_settlement_notice_send')).toBe('sales');
    expect(inferCoworkerKeyFromKind('crm.lifecycle_reminder_send')).toBe('sales');
    expect(inferCoworkerKeyFromKind('crm.restock_waitlist_notice_send')).toBe('sales');
    expect(inferCoworkerKeyFromKind('kernel.party_fill_contact')).toBe('sales');

    expect(inferCoworkerKeyFromKind('kernel.zalo_broadcast_send')).toBe('marketing');
    expect(inferCoworkerKeyFromKind('social.occasion_pack_apply')).toBe('marketing');
    expect(inferCoworkerKeyFromKind('email.campaign_schedule')).toBe('marketing');
  });
});

describe('Typed VI/EN Engage proposal detail cards & blocking safety gates', () => {
  it('formats Wave F-I CRM proposals with decimal money, localized enums, and hides redundant UUIDs', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    // Wave G2: Gift card expiry reminder
    const giftCardDetail = makeEngageDetail(
      'crm.gift_card_expiry_reminder_send',
      [
        { label: 'party', value: 'Nguyễn Lan Anh' },
        { label: 'giftCard', value: 'GC-2026-8899' },
        { label: 'giftCardBalance', value: '1500000 VND' },
        { label: 'giftCardExpiresAt', value: '2026-12-31' },
      ],
      [
        { key: 'giftCardId', value: SAMPLE_UUID },
        { key: 'message', value: 'Chị Lan Anh ơi, thẻ quà tặng sắp hết hạn cuối tháng này ạ.', long: true },
      ],
    );

    const gcVi = buildEngageProposalCardView(giftCardDetail, { locale: 'vi', t: tVi });
    expect(gcVi).not.toBeNull();
    expect(gcVi!.kindLabel).toBe('Gửi nhắc thẻ quà tặng sắp hết hạn');
    expect(gcVi!.aboutRows.find((r) => r.key === 'giftCardBalance')?.value).toBe('1.500.000 ₫');
    expect(gcVi!.aboutRows.find((r) => r.key === 'giftCardExpiresAt')?.value).toBe('31/12/2026');
    // Redundant giftCardId UUID hidden because `about` already names `giftCard`
    expect(gcVi!.fieldRows.some((r) => r.key === 'giftCardId')).toBe(false);
    expect(gcVi!.fieldRows.find((r) => r.key === 'message')?.long).toBe(true);

    // Wave H: Affiliate settlement notice with VND expected payout
    const affiliateDetail = makeEngageDetail(
      'crm.affiliate_settlement_notice_send',
      [
        { label: 'affiliatePartner', value: 'Minh Khôi (CTV-01)' },
        { label: 'statementMonth', value: '2026-12' },
      ],
      [
        { key: 'affiliatePartnerId', value: SAMPLE_UUID },
        { key: 'expectedNetPayableVnd', value: '3250000' },
        { key: 'statementMonth', value: '2026-12' },
      ],
    );
    const affEn = buildEngageProposalCardView(affiliateDetail, { locale: 'en', t: tEn });
    expect(affEn!.kindLabel).toBe('Send affiliate commission statement notice');
    expect(affEn!.fieldRows.find((r) => r.key === 'expectedNetPayableVnd')?.value).toBe('3,250,000 ₫');
    expect(affEn!.fieldRows.some((r) => r.key === 'affiliatePartnerId')).toBe(false);

    // Wave I2/I3: Lifecycle reminder & Restock waitlist notice
    const lifecycleDetail = makeEngageDetail(
      'crm.lifecycle_reminder_send',
      [
        { label: 'party', value: 'Trần Bảo' },
        { label: 'lifecycleKind', value: 'birthday' },
        { label: 'dueOn', value: '2026-12-28' },
        { label: 'promoCode', value: 'HPBD20' },
      ],
      [
        { key: 'partyId', value: SAMPLE_UUID },
        { key: 'promoCodeId', value: SAMPLE_UUID_2 },
      ],
    );
    const lcVi = buildEngageProposalCardView(lifecycleDetail, { locale: 'vi', t: tVi });
    expect(lcVi!.aboutRows.find((r) => r.key === 'lifecycleKind')?.value).toBe('Ưu đãi sinh nhật');
    expect(lcVi!.fieldRows).toHaveLength(0);

    const restockDetail = makeEngageDetail(
      'crm.restock_waitlist_notice_send',
      [
        { label: 'restockItem', value: 'Cà phê Arabica 1kg' },
        { label: 'restockWaitlistStatus', value: 'waiting' },
      ],
      [{ key: 'waitlistId', value: SAMPLE_UUID }],
    );
    const rsEn = buildEngageProposalCardView(restockDetail, { locale: 'en', t: tEn });
    expect(rsEn!.aboutRows.find((r) => r.key === 'restockWaitlistStatus')?.value).toBe('Waiting');
    expect(rsEn!.fieldRows).toHaveLength(0);
  });

  it('formats direct sales order lines with warrantyMonths without raw JSON blobs and flags stock link mismatches', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    const detail = makeEngageDetail(
      'crm.sales_order_create_direct',
      [
        { label: 'contact', value: 'Thu Hà' },
        { label: 'orderTotal', value: '540000 VND' },
        {
          label: 'orderStockLinks',
          value: JSON.stringify([
            { line: 1, status: 'unit_mismatch', code: 'CF-01', name: 'Cà phê', unit: 'kg', lineUnit: 'gói' },
          ]),
        },
      ],
      [
        { key: 'currency', value: 'VND' },
        {
          key: 'lines',
          value: JSON.stringify([
            {
              kind: 'item',
              description: 'Cà phê Arabica',
              unit: 'gói',
              quantity: '2',
              unitPrice: '250000',
              vatRate: '8%',
              warrantyMonths: 12,
              stockItemId: SAMPLE_UUID,
            },
          ]),
        },
      ],
    );

    const view = buildEngageProposalCardView(detail, { locale: 'vi', t: tVi });
    expect(view).not.toBeNull();
    // Raw orderStockLinks JSON never leaked into aboutRows
    expect(view!.aboutRows.some((r) => r.key === 'orderStockLinks')).toBe(false);
    const linesRow = view!.fieldRows.find((r) => r.key === 'lines');
    expect(linesRow?.value).toContain('2 gói x Cà phê Arabica');
    expect(linesRow?.value).toContain('250.000 ₫');
    expect(linesRow?.value).toContain('Bảo hành 12 tháng');
    expect(linesRow?.value).toContain('[CF-01: kg != gói]');
    const viewEn = buildEngageProposalCardView(detail, { locale: 'en', t: tEn });
    expect(viewEn!.fieldRows.find((r) => r.key === 'lines')?.value).toContain('Warranty 12 mo');
    expect(view!.warnings.some((w) => w.id === 'stock-link-issue' && w.severity === 'danger')).toBe(true);
    expect(isEngageBlockingWarning(detail)).toBe(true);
    expect(view!.blocksApprove).toBe(true);
    const guards = resolveInboxActionGuards(detail, {
      isOffline: false,
      editingAccounts: false,
      acceptFailedChecks: false,
      acceptUnverifiedSig: false,
    });
    expect(guards.hasEngageBlockingFlag).toBe(true);
    expect(guards.canApproveNow).toBe(false);
  });

  it('preserves full checkinDraft on crm.retainer_renewal when about.renewalCheckin is truncated', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    const shortDraft = 'Cảm ơn anh đã đồng hành quý này.';
    const identicalDetail = makeEngageDetail(
      'crm.retainer_renewal',
      [
        { label: 'retainerTitle', value: 'Hợp đồng bảo trì năm' },
        { label: 'renewalCheckin', value: shortDraft },
      ],
      [{ key: 'checkinDraft', value: shortDraft, long: true }],
    );
    const identicalView = buildEngageProposalCardView(identicalDetail, { locale: 'vi', t: tVi });
    expect(identicalView!.fieldRows.some((r) => r.key === 'checkinDraft')).toBe(false);

    const fullDraft = `${'A'.repeat(1000)} phần nội dung cam kết ở cuối cần người duyệt xem đủ.`;
    const truncatedAbout = `${'A'.repeat(999)}...`;
    const truncatedDetail = makeEngageDetail(
      'crm.retainer_renewal',
      [
        { label: 'retainerTitle', value: 'Hợp đồng bảo trì năm' },
        { label: 'renewalCheckin', value: truncatedAbout },
      ],
      [{ key: 'checkinDraft', value: fullDraft, long: true }],
    );
    const truncatedVi = buildEngageProposalCardView(truncatedDetail, { locale: 'vi', t: tVi });
    const draftRowVi = truncatedVi!.fieldRows.find((r) => r.key === 'checkinDraft');
    expect(draftRowVi?.label).toBe('Nội dung trao đổi gia hạn');
    expect(draftRowVi?.value).toBe(fullDraft);
    expect(draftRowVi?.long).toBe(true);

    const truncatedEn = buildEngageProposalCardView(truncatedDetail, { locale: 'en', t: tEn });
    expect(truncatedEn!.fieldRows.find((r) => r.key === 'checkinDraft')?.label).toBe(
      'Renewal check-in draft',
    );
  });

  it('blocks one-tap mobile approval when conversationMoved, itemFiguresCheck mismatch, or stockPromiseFlag is present', () => {
    const tVi = createTranslator('vi');

    const movedDetail = makeEngageDetail(
      'kernel.conversation_reply',
      [
        { label: 'contact', value: 'Anh Nam' },
        { label: 'conversationMoved', value: 'true' },
      ],
      [{ key: 'body', value: 'Dạ em gửi báo giá ạ', long: true }],
    );

    expect(isEngageBlockingWarning(movedDetail)).toBe(true);
    const movedGuards = resolveInboxActionGuards(movedDetail, {
      isOffline: false,
      editingAccounts: false,
      acceptFailedChecks: false,
      acceptUnverifiedSig: false,
    });
    expect(movedGuards.hasEngageBlockingFlag).toBe(true);
    expect(movedGuards.canApproveNow).toBe(false);
    expect(movedGuards.showWebPrimary).toBe(true);

    const mismatchDetail = makeEngageDetail(
      'kernel.conversation_reply',
      [{ label: 'itemFiguresCheck', value: 'mismatch: 200k' }],
      [{ key: 'body', value: 'Giá 200k ạ', long: true }],
    );
    expect(isEngageBlockingWarning(mismatchDetail)).toBe(true);
    const mismatchView = buildEngageProposalCardView(mismatchDetail, { locale: 'vi', t: tVi });
    expect(mismatchView!.blocksApprove).toBe(true);
    expect(mismatchView!.warnings.some((w) => w.id === 'item-figures-mismatch')).toBe(true);

    const promiseDetail = makeEngageDetail(
      'kernel.conversation_reply',
      [{ label: 'stockPromiseFlag', value: 'còn 50 cái' }],
      [{ key: 'body', value: 'Bên em còn 50 cái nhé', long: true }],
    );
    expect(isEngageBlockingWarning(promiseDetail)).toBe(true);

    // Clean pending proposal allows approve
    const cleanDetail = makeEngageDetail(
      'crm.service_pack_renewal_send',
      [
        { label: 'party', value: 'Chị Mai' },
        { label: 'servicePack', value: 'Gói Spa 10 buổi' },
        { label: 'servicePackRemaining', value: '1' },
      ],
      [{ key: 'message', value: 'Chị Mai ơi, gói Spa còn 1 buổi ạ.', long: true }],
    );
    expect(isEngageBlockingWarning(cleanDetail)).toBe(false);
    const cleanGuards = resolveInboxActionGuards(cleanDetail, {
      isOffline: false,
      editingAccounts: false,
      acceptFailedChecks: false,
      acceptUnverifiedSig: false,
    });
    expect(cleanGuards.canApproveNow).toBe(true);
  });

  it('maintains VI/EN i18n parity, zero em/en dashes, and enforces hasEngageBlockingFlag in ApprovalDetailScreen', () => {
    expect(Object.keys(ENGAGE_APPROVAL_MESSAGES_EN).sort()).toEqual(
      Object.keys(ENGAGE_APPROVAL_MESSAGES_VI).sort(),
    );
    for (const value of [
      ...Object.values(ENGAGE_APPROVAL_MESSAGES_VI),
      ...Object.values(ENGAGE_APPROVAL_MESSAGES_EN),
    ]) {
      expect(value).not.toMatch(/[\u2014\u2013]/);
    }

    const mobileRoot = join(import.meta.dirname, '..');
    const detailSrc = readFileSync(
      join(mobileRoot, 'src', 'screens', 'approvals', 'ApprovalDetailScreen.tsx'),
      'utf8',
    );
    expect(detailSrc).toContain('if (inboxGuards.hasEngageBlockingFlag) return;');
    expect(detailSrc).toContain('!inboxGuards.hasEngageBlockingFlag');
  });
});

describe('Wave K3 Uy ads.campaign_launch mobile approvals parity', () => {
  const makeLaunchAdsView = (
    overrides: Partial<AdsProposalDetail> & {
      mediaFileId?: string | null;
      sourcePostId?: string | null;
      origin?: 'human' | 'ai';
      variants?: Array<{
        headline: string;
        primaryText: string;
        callToAction: 'learn_more' | 'shop_now' | 'sign_up' | 'contact_us' | 'send_message' | 'no_button';
        creativeAssetId?: string | null;
        mediaFileId?: string | null;
      }>;
    } = {},
  ): AdsProposalDetail => ({
    platform: overrides.platform ?? 'tiktok_ads',
    canLaunch: overrides.canLaunch === undefined ? true : overrides.canLaunch,
    change: {
      change: 'campaign_launch',
      draftId: SAMPLE_UUID,
      adAccountId: SAMPLE_UUID_2,
      adAccountName: 'TikTok Shop Cua Hang',
      amount: '1500000',
      currency: 'VND',
      days: 5,
      origin: overrides.origin ?? 'ai',
      aiFields: ['name', 'dailyBudget', 'variants'],
      plan: {
        name: 'Khuyen mai Tet 2027',
        objective: 'traffic',
        dailyBudget: '300000',
        startOn: '2027-01-10',
        endOn: '2027-01-14',
        targeting: {
          locations: [{ country: 'VN', region: 'Ho Chi Minh' }],
          ageMin: 22,
          ageMax: 45,
          gender: 'female',
          interests: ['Coffee', 'Gift'],
        },
        linkUrl: 'https://example.com/tet-2027',
        pageConnectionId: null,
        sourcePostId: overrides.sourcePostId ?? null,
        mediaFileId: overrides.mediaFileId === undefined ? SAMPLE_UUID : overrides.mediaFileId,
        variants: overrides.variants ?? [
          {
            headline: 'Uu dai qua Tet',
            primaryText: 'Giam 20% cho don dau tien trong tuan nay.',
            callToAction: 'shop_now',
          },
        ],
      },
    },
  });

  it('renders localized VI/EN platform, objective, budget, max spend, schedule, creative preview, and CTA without raw UUIDs', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    const viCard = buildAdsProposalCardView(makeLaunchAdsView({ platform: 'tiktok_ads' }), {
      locale: 'vi',
      t: tVi,
    });
    expect(viCard).not.toBeNull();
    expect(viCard!.title).toBe('Chạy chiến dịch quảng cáo');
    expect(viCard!.title).not.toContain('campaign_launch');
    expect(viCard!.platformLabel).toBe('TikTok Ads');
    expect(viCard!.accountLine).toContain('TikTok Shop Cua Hang');
    expect(viCard!.amountText).toBe('1.500.000 ₫');
    expect(viCard!.showNoLauncherWarning).toBe(false);
    expect(viCard!.campaign!.objectiveLine).toBe('Mục tiêu: Lượt truy cập');
    expect(viCard!.campaign!.dailyBudgetLine).toContain('300.000 ₫');
    expect(viCard!.campaign!.dailyBudgetLine).toContain('5 ngày');
    expect(viCard!.campaign!.maxSpendLine).toBe('Chi tiêu tối đa: 1.500.000 ₫');
    expect(viCard!.campaign!.scheduleLine).toContain('10/01/2027 -> 14/01/2027');
    expect(viCard!.campaign!.audienceLine).toContain('Nữ');
    expect(viCard!.campaign!.destinationLine).toContain('https://example.com/tet-2027');
    expect(viCard!.campaign!.creativePreviewLine).toBe(
      'Tài nguyên mẫu quảng cáo: Đính kèm hình ảnh hoặc video từ thư viện',
    );
    expect(viCard!.campaign!.creativePreviewLine).not.toContain(SAMPLE_UUID);
    expect(viCard!.campaign!.aiDraftedBadge).toBe('Bản nháp AI (3 trường)');
    expect(viCard!.campaign!.variants[0]?.ctaLabel).toBe('Mua ngay');

    const enCard = buildAdsProposalCardView(
      makeLaunchAdsView({ platform: 'google_ads', canLaunch: false, mediaFileId: null, sourcePostId: SAMPLE_UUID_2 }),
      { locale: 'en', t: tEn },
    );
    expect(enCard!.title).toBe('Launch ad campaign');
    expect(enCard!.platformLabel).toBe('Google Ads');
    expect(enCard!.showNoLauncherWarning).toBe(true);
    expect(enCard!.campaign!.objectiveLine).toBe('Objective: Traffic');
    expect(enCard!.campaign!.creativePreviewLine).toBe(
      'Creative preview: Uses published Social post creative',
    );
    expect(enCard!.campaign!.variants[0]?.ctaLabel).toBe('Shop now');

    expect(formatAdsPlatformLabel('meta_ads')).toBe('Meta Ads');
    expect(formatAdsPlatformLabel('google_ads')).toBe('Google Ads');
    expect(formatAdsPlatformLabel('tiktok_ads')).toBe('TikTok Ads');
  });

  it('recognizes per-variant creativeAssetId and mediaFileId bindings and explicit detachment (#13261)', () => {
    const tEn = createTranslator('en');

    // Per-variant mediaFileId when top-level plan.mediaFileId is null.
    const variantMediaCard = buildAdsProposalCardView(
      makeLaunchAdsView({
        mediaFileId: null,
        sourcePostId: null,
        variants: [
          {
            headline: 'Variant A',
            primaryText: 'Body A',
            callToAction: 'shop_now',
            mediaFileId: SAMPLE_UUID,
          },
        ],
      }),
      { locale: 'en', t: tEn },
    );
    expect(variantMediaCard!.campaign!.creativePreviewLine).toBe(
      'Creative preview: Media library image or video attached',
    );

    // Per-variant creativeAssetId when mediaFileId is null, combined with sourcePostId -> Both.
    const variantAssetAndPostCard = buildAdsProposalCardView(
      makeLaunchAdsView({
        mediaFileId: null,
        sourcePostId: SAMPLE_UUID_2,
        variants: [
          {
            headline: 'Variant B',
            primaryText: 'Body B',
            callToAction: 'learn_more',
            creativeAssetId: SAMPLE_UUID,
            mediaFileId: null,
          },
        ],
      }),
      { locale: 'en', t: tEn },
    );
    expect(variantAssetAndPostCard!.campaign!.creativePreviewLine).toBe(
      'Creative preview: Published Social post and media asset attached',
    );

    // Explicitly detached media (variant.mediaFileId === null) overrides top-level plan.mediaFileId.
    const detachedCard = buildAdsProposalCardView(
      makeLaunchAdsView({
        mediaFileId: SAMPLE_UUID,
        sourcePostId: null,
        variants: [
          {
            headline: 'Variant C',
            primaryText: 'Body C',
            callToAction: 'learn_more',
            mediaFileId: null,
          },
        ],
      }),
      { locale: 'en', t: tEn },
    );
    expect(detachedCard!.campaign!.creativePreviewLine).toBe('Creative preview: Text-only ad copy');
  });

  it('attributes ads.campaign_launch to Uy and gates 1-tap approval until ads detail is loaded', () => {
    expect(inferCoworkerKeyFromKind('ads.campaign_launch')).toBe('marketing');
    expect(isSupportedMobileInboxKind('ads.campaign_launch')).toBe(true);

    const detail = {
      id: SAMPLE_UUID,
      kind: 'ads.campaign_launch',
      status: 'pending',
      title: 'Launch ad campaign',
      revision: 1,
      canApprove: true,
      canEdit: false,
      canReject: true,
      approveReason: null,
      failedChecks: 0,
      warnChecks: 0,
      unclassifiedLines: 0,
      signatureStatus: null,
      extraction: null,
      payload: null,
      voucher: null,
      journalVoucher: null,
      reversal: null,
      supplierPayment: null,
      engage: null,
    } as unknown as InboxDetail;

    const waitingGuards = resolveInboxActionGuards(detail, {
      isOffline: false,
      editingAccounts: false,
      acceptFailedChecks: false,
      acceptUnverifiedSig: false,
      adsLoaded: false,
    });
    expect(waitingGuards.canApproveNow).toBe(false);

    const readyGuards = resolveInboxActionGuards(detail, {
      isOffline: false,
      editingAccounts: false,
      acceptFailedChecks: false,
      acceptUnverifiedSig: false,
      adsLoaded: true,
    });
    expect(readyGuards.canApproveNow).toBe(true);
    expect(readyGuards.canRejectNow).toBe(true);
  });
});
