// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Vietnamese & English installment payment reminder + VietQR Zalo OA handoff text builder (#7852, Slice 31).
// Works 100% with AI off. Uses integer string formatting (no JS float math on money amounts).

export interface InstallmentReminderBankInfo {
  bankName: string;
  bankCode?: string | null;
  accountNumber: string;
  accountHolder: string;
}

export interface InstallmentReminderTextInput {
  installmentSeq: number;
  installmentLabel: string;
  amount: string;
  dueDate?: string | null | undefined;
  paymentCode: string;
  envelopeTitle?: string | null | undefined;
  recipientName?: string | null | undefined;
  bank?: InstallmentReminderBankInfo | null | undefined;
  language?: 'vi' | 'en' | undefined;
}

export function formatInstallmentVndText(rawAmount: string, language: 'vi' | 'en' = 'vi'): string {
  const digits = rawAmount.trim().replace(/[^\d]/g, '') || '0';
  const normalized = digits.replace(/^0+(?=\d)/, '') || '0';
  const sep = language === 'en' ? ',' : '.';
  return `${normalized.replace(/\B(?=(\d{3})+(?!\d))/g, sep)} VND`;
}

export function formatInstallmentDueDateText(dueDate: string | null | undefined): string | null {
  if (!dueDate) return null;
  const trimmed = dueDate.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return trimmed || null;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function buildInstallmentReminderText(input: InstallmentReminderTextInput): {
  subject: string;
  body: string;
} {
  const lang = input.language ?? 'vi';
  const amountText = formatInstallmentVndText(input.amount, lang);
  const dueText = formatInstallmentDueDateText(input.dueDate);
  const title = input.envelopeTitle?.trim() || (lang === 'en' ? 'Contract' : 'Hợp đồng');
  const label = input.installmentLabel.trim() || (lang === 'en' ? `Installment #${input.installmentSeq}` : `Đợt ${input.installmentSeq}`);
  const recipient = input.recipientName?.trim() || null;
  const bank = input.bank ?? null;

  if (lang === 'en') {
    const subject = `Payment reminder: ${label} - ${title}`.slice(0, 200);
    const lines = [
      recipient ? `Hello ${recipient},` : 'Hello,',
      '',
      `This is a polite reminder for installment #${input.installmentSeq} (${label}) under "${title}".`,
      `Amount: ${amountText}${dueText ? ` (due ${dueText})` : ''}.`,
      ...(bank
        ? [
            `VietQR transfer details: ${bank.bankName} - Account ${bank.accountNumber} - ${bank.accountHolder}.`,
            `Transfer memo: ${input.paymentCode}.`,
          ]
        : [`Transfer memo (VietQR): ${input.paymentCode}.`]),
      '',
      'If you have already completed this transfer, please disregard this reminder. Thank you!',
    ];
    return { subject, body: lines.join('\n') };
  }

  const subject = `Nhắc thanh toán ${label} - ${title}`.slice(0, 200);
  const lines = [
    recipient ? `Chào anh/chị ${recipient},` : 'Chào anh/chị,',
    '',
    `Xin phép gửi lời nhắc thanh toán đợt ${input.installmentSeq} (${label}) theo hợp đồng "${title}".`,
    `Số tiền: ${amountText}${dueText ? ` (hạn thanh toán ${dueText})` : ''}.`,
    ...(bank
      ? [
          `Thông tin chuyển khoản VietQR: ${bank.bankName} - STK ${bank.accountNumber} - Chủ TK ${bank.accountHolder}.`,
          `Nội dung chuyển khoản: ${input.paymentCode}.`,
        ]
      : [`Nội dung chuyển khoản (VietQR): ${input.paymentCode}.`]),
    '',
    'Nếu anh/chị đã chuyển khoản, vui lòng bỏ qua tin nhắn này. Xin cảm ơn!',
  ];
  return { subject, body: lines.join('\n') };
}

export function buildInstallmentZaloHandoffText(input: InstallmentReminderTextInput): string {
  const { body } = buildInstallmentReminderText(input);
  return body;
}
