// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 46 (#8019, Refs #3318, #3319): deterministic Zalo/Email reminder message templates
// per contract category with single-pass placeholder interpolation (100% AI-off).
import type {
  SignReminderTemplateCategory,
  SignReminderTemplatesMap,
} from '@ludy/kernel-contract';

export const SIGN_REMINDER_TEMPLATE_PLACEHOLDERS = [
  '{{ten_nguoi_ky}}',
  '{{ten_hop_dong}}',
  '{{han_ky}}',
  '{{ten_cong_ty}}',
] as const;

export interface ResolvedReminderTemplate {
  emailSubject: string;
  emailBody: string;
  zaloMessage: string;
}

export interface ReminderTemplateVariables {
  signerName?: string | null | undefined;
  contractTitle?: string | null | undefined;
  deadlineText?: string | null | undefined;
  companyName?: string | null | undefined;
}

const DEFAULT_TEMPLATES_VI: Record<SignReminderTemplateCategory, ResolvedReminderTemplate> = {
  service_contract: {
    emailSubject: 'Nhắc ký Hợp đồng dịch vụ: {{ten_hop_dong}}',
    emailBody:
      'Kính gửi {{ten_nguoi_ky}},\n{{ten_cong_ty}} gửi lời nhắc về Hợp đồng dịch vụ "{{ten_hop_dong}}". Vui lòng rà soát và hoàn tất ký trước {{han_ky}} để hai bên kịp triển khai dịch vụ đúng tiến độ.',
    zaloMessage:
      'Chào {{ten_nguoi_ky}}, {{ten_cong_ty}} xin nhắc lịch ký Hợp đồng dịch vụ "{{ten_hop_dong}}" trước {{han_ky}} để kịp tiến độ triển khai.',
  },
  lease_contract: {
    emailSubject: 'Nhắc ký Hợp đồng thuê: {{ten_hop_dong}}',
    emailBody:
      'Kính gửi {{ten_nguoi_ky}},\n{{ten_cong_ty}} xin nhắc Anh/Chị hoàn tất ký Hợp đồng thuê "{{ten_hop_dong}}" trước {{han_ky}} để đảm bảo thủ tục bàn giao đúng hẹn.',
    zaloMessage:
      'Chào {{ten_nguoi_ky}}, {{ten_cong_ty}} xin nhắc Anh/Chị ký Hợp đồng thuê "{{ten_hop_dong}}" trước {{han_ky}} để hoàn tất thủ tục bàn giao.',
  },
  sales_purchase: {
    emailSubject: 'Nhắc ký Hợp đồng mua bán / đơn hàng: {{ten_hop_dong}}',
    emailBody:
      'Kính gửi {{ten_nguoi_ky}},\n{{ten_cong_ty}} trân trọng nhắc Anh/Chị xem và ký "{{ten_hop_dong}}" trước {{han_ky}} để bộ phận kho vận chuẩn bị giao hàng đúng kế hoạch.',
    zaloMessage:
      'Chào {{ten_nguoi_ky}}, {{ten_cong_ty}} nhắc ký "{{ten_hop_dong}}" trước {{han_ky}} để xác nhận đơn và giữ lịch giao hàng.',
  },
  nda: {
    emailSubject: 'Nhắc ký Thỏa thuận bảo mật (NDA): {{ten_hop_dong}}',
    emailBody:
      'Kính gửi {{ten_nguoi_ky}},\nĐể hai bên có thể trao đổi tài liệu chi tiết, {{ten_cong_ty}} xin nhắc Anh/Chị hoàn tất ký Thỏa thuận bảo mật "{{ten_hop_dong}}" trước {{han_ky}}.',
    zaloMessage:
      'Chào {{ten_nguoi_ky}}, nhờ Anh/Chị ký giúp Thỏa thuận bảo mật "{{ten_hop_dong}}" từ {{ten_cong_ty}} trước {{han_ky}} để hai bên bắt đầu trao đổi tài liệu.',
  },
  acceptance_liquidation: {
    emailSubject: 'Nhắc ký Biên bản nghiệm thu / thanh lý: {{ten_hop_dong}}',
    emailBody:
      'Kính gửi {{ten_nguoi_ky}},\n{{ten_cong_ty}} xin nhắc Anh/Chị xác nhận và ký "{{ten_hop_dong}}" trước {{han_ky}} để hai bên hoàn tất hồ sơ quyết toán và xuất hóa đơn.',
    zaloMessage:
      'Chào {{ten_nguoi_ky}}, {{ten_cong_ty}} xin nhắc Anh/Chị ký "{{ten_hop_dong}}" trước {{han_ky}} để hoàn tất hồ sơ nghiệm thu và quyết toán.',
  },
  general: {
    emailSubject: 'Nhắc ký tài liệu: {{ten_hop_dong}}',
    emailBody:
      'Kính gửi {{ten_nguoi_ky}},\n{{ten_cong_ty}} gửi lời nhắc về tài liệu "{{ten_hop_dong}}" đang chờ chữ ký của Anh/Chị. Vui lòng hoàn tất ký trước {{han_ky}}.',
    zaloMessage:
      'Chào {{ten_nguoi_ky}}, {{ten_cong_ty}} xin nhắc Anh/Chị xem và ký tài liệu "{{ten_hop_dong}}" trước {{han_ky}}.',
  },
};

const DEFAULT_TEMPLATES_EN: Record<SignReminderTemplateCategory, ResolvedReminderTemplate> = {
  service_contract: {
    emailSubject: 'Reminder to sign Service Agreement: {{ten_hop_dong}}',
    emailBody:
      'Dear {{ten_nguoi_ky}},\n{{ten_cong_ty}} is following up on the Service Agreement "{{ten_hop_dong}}". Please review and sign by {{han_ky}} so we can keep the delivery schedule on track.',
    zaloMessage:
      'Hi {{ten_nguoi_ky}}, friendly reminder from {{ten_cong_ty}} to sign Service Agreement "{{ten_hop_dong}}" by {{han_ky}} so we can stay on schedule.',
  },
  lease_contract: {
    emailSubject: 'Reminder to sign Lease Agreement: {{ten_hop_dong}}',
    emailBody:
      'Dear {{ten_nguoi_ky}},\n{{ten_cong_ty}} kindly reminds you to review and sign the Lease Agreement "{{ten_hop_dong}}" by {{han_ky}} to finalize handover on time.',
    zaloMessage:
      'Hi {{ten_nguoi_ky}}, reminder from {{ten_cong_ty}} to sign Lease Agreement "{{ten_hop_dong}}" by {{han_ky}} for timely handover.',
  },
  sales_purchase: {
    emailSubject: 'Reminder to sign Sales / Purchase Contract: {{ten_hop_dong}}',
    emailBody:
      'Dear {{ten_nguoi_ky}},\n{{ten_cong_ty}} is following up on "{{ten_hop_dong}}". Please sign by {{han_ky}} so our team can confirm the order and delivery schedule.',
    zaloMessage:
      'Hi {{ten_nguoi_ky}}, reminder from {{ten_cong_ty}} to sign "{{ten_hop_dong}}" by {{han_ky}} to confirm the order and delivery slot.',
  },
  nda: {
    emailSubject: 'Reminder to sign NDA: {{ten_hop_dong}}',
    emailBody:
      'Dear {{ten_nguoi_ky}},\nTo proceed with sharing confidential details, {{ten_cong_ty}} kindly reminds you to sign "{{ten_hop_dong}}" by {{han_ky}}.',
    zaloMessage:
      'Hi {{ten_nguoi_ky}}, please sign the NDA "{{ten_hop_dong}}" from {{ten_cong_ty}} by {{han_ky}} so we can share project documents.',
  },
  acceptance_liquidation: {
    emailSubject: 'Reminder to sign Acceptance / Liquidation Minutes: {{ten_hop_dong}}',
    emailBody:
      'Dear {{ten_nguoi_ky}},\n{{ten_cong_ty}} kindly reminds you to confirm and sign "{{ten_hop_dong}}" by {{han_ky}} to complete settlement and invoicing.',
    zaloMessage:
      'Hi {{ten_nguoi_ky}}, reminder from {{ten_cong_ty}} to sign "{{ten_hop_dong}}" by {{han_ky}} to wrap up acceptance and billing.',
  },
  general: {
    emailSubject: 'Reminder to sign document: {{ten_hop_dong}}',
    emailBody:
      'Dear {{ten_nguoi_ky}},\n{{ten_cong_ty}} is sending a friendly reminder that "{{ten_hop_dong}}" is awaiting your signature. Please complete signing by {{han_ky}}.',
    zaloMessage:
      'Hi {{ten_nguoi_ky}}, friendly reminder from {{ten_cong_ty}} to review and sign "{{ten_hop_dong}}" by {{han_ky}}.',
  },
};

export function getDefaultReminderTemplate(
  category: SignReminderTemplateCategory,
  locale: 'vi' | 'en',
): ResolvedReminderTemplate {
  return locale === 'en' ? DEFAULT_TEMPLATES_EN[category] : DEFAULT_TEMPLATES_VI[category];
}

export function isCategoryCustomized(
  category: SignReminderTemplateCategory,
  customMap: SignReminderTemplatesMap | null | undefined,
): boolean {
  const entry = customMap?.[category];
  if (!entry) return false;
  return Boolean(
    (entry.emailSubject && entry.emailSubject.trim().length > 0) ||
      (entry.emailBody && entry.emailBody.trim().length > 0) ||
      (entry.zaloMessage && entry.zaloMessage.trim().length > 0),
  );
}

export function resolveReminderTemplate(
  category: SignReminderTemplateCategory,
  customMap: SignReminderTemplatesMap | null | undefined,
  locale: 'vi' | 'en',
): ResolvedReminderTemplate {
  const fallback = getDefaultReminderTemplate(category, locale);
  const custom = customMap?.[category];
  return {
    emailSubject: custom?.emailSubject?.trim() || fallback.emailSubject,
    emailBody: custom?.emailBody?.trim() || fallback.emailBody,
    zaloMessage: custom?.zaloMessage?.trim() || fallback.zaloMessage,
  };
}

function sanitizePlaceholderValue(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}{}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

const PLACEHOLDER_REGEX = /\{\{(ten_nguoi_ky|ten_hop_dong|han_ky|ten_cong_ty)\}\}/g;

/**
 * Single-pass deterministic placeholder interpolation.
 * Substituted runtime values are stripped of control/format chars and braces so untrusted
 * input can never inject recursive placeholders or bidi spoofing characters.
 */
export function interpolateReminderTemplate(
  templateText: string,
  variables: ReminderTemplateVariables,
  locale: 'vi' | 'en',
): string {
  const defaults =
    locale === 'en'
      ? {
          ten_nguoi_ky: 'Customer',
          ten_hop_dong: 'the document',
          han_ky: 'the earliest convenience',
          ten_cong_ty: 'our team',
        }
      : {
          ten_nguoi_ky: 'Quý khách',
          ten_hop_dong: 'tài liệu',
          han_ky: 'sớm nhất có thể',
          ten_cong_ty: 'công ty chúng tôi',
        };

  const values: Record<string, string> = {
    ten_nguoi_ky: sanitizePlaceholderValue(variables.signerName) || defaults.ten_nguoi_ky,
    ten_hop_dong: sanitizePlaceholderValue(variables.contractTitle) || defaults.ten_hop_dong,
    han_ky: sanitizePlaceholderValue(variables.deadlineText) || defaults.han_ky,
    ten_cong_ty: sanitizePlaceholderValue(variables.companyName) || defaults.ten_cong_ty,
  };

  return templateText.replace(PLACEHOLDER_REGEX, (_match, key: string) => values[key] ?? '');
}

function foldVietnameseSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/\p{Diacritic}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Deterministic keyword classifier for picking the initial reminder template category. */
export function inferContractReminderCategory(
  docTitle: string | null | undefined,
  sourceKind?: string | null | undefined,
): SignReminderTemplateCategory {
  const folded = foldVietnameseSearchText(docTitle ?? '');

  if (
    /\bnda\b/.test(folded) ||
    folded.includes('bao mat') ||
    folded.includes('khong tiet lo') ||
    folded.includes('confidential') ||
    folded.includes('non-disclosure') ||
    folded.includes('nondisclosure')
  ) {
    return 'nda';
  }

  if (
    folded.includes('nghiem thu') ||
    folded.includes('thanh ly') ||
    folded.includes('ban giao') ||
    folded.includes('bien ban') ||
    folded.includes('acceptance') ||
    folded.includes('liquidation') ||
    folded.includes('handover')
  ) {
    return 'acceptance_liquidation';
  }

  if (
    folded.includes('thue') ||
    folded.includes('mat bang') ||
    folded.includes('van phong') ||
    folded.includes('nha xuong') ||
    folded.includes('lease') ||
    folded.includes('rental')
  ) {
    return 'lease_contract';
  }

  if (
    sourceKind === 'crm_quote' ||
    sourceKind === 'crm_order' ||
    folded.includes('mua ban') ||
    folded.includes('cung cap hang') ||
    folded.includes('don hang') ||
    folded.includes('bao gia') ||
    folded.includes('purchase') ||
    folded.includes('sales') ||
    folded.includes('supply') ||
    folded.includes('quotation')
  ) {
    return 'sales_purchase';
  }

  if (
    folded.includes('dich vu') ||
    folded.includes('tu van') ||
    folded.includes('trien khai') ||
    folded.includes('bao tri') ||
    folded.includes('thiet ke') ||
    folded.includes('service') ||
    folded.includes('consulting') ||
    folded.includes('retainer') ||
    folded.includes('maintenance')
  ) {
    return 'service_contract';
  }

  return 'general';
}
