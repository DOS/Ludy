// SPDX-License-Identifier: AGPL-3.0-only
// Wave 44A (Slice 139, #12560): Employee Onboarding Signing Packet (Multi-Doc Bundle Sender).
// Lets Vietnam SME owners/HR pick 1 new hire (Workspace Team Member Picker or manual entry),
// select 2-5 templates (pre-selecting Wave 43E internal starter templates by default), send
// linked envelopes in one guided step using existing RPCs, track signed vs pending progress
// per new hire with 1-click reminder copy, and optionally request a metered Vy summary.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  COWORKER_ROSTER,
  vietnamToday,
  type SignContractDraftVariables,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import {
  filterTeamMembers,
  normalizeTeamMembers,
  resolveTeamMemberDisplayName,
  type BulkTeamMemberCandidate,
} from '../../features/sign/bulk-team-roster.ts';
import { clientForOrg, errorMessage, getCurrentOrg, orpc, queryClient } from '../../lib/api.ts';
import {
  formatSignSessionError,
  readVerifiedSession,
  signApi,
  SignSessionMismatchError,
  SignSessionUnverifiedError,
  uploadSignPdf,
  type SignDeliveryMode,
  type SignEnvelopeSummary,
  type SignStarterTemplateKind,
  type SignTemplateRoleRecord,
  type SignTemplateSummary,
} from '../../lib/sign-api.ts';
import { buildBundleDraftEnvelopeFields } from '../../lib/sign-starter-bundles.ts';
import {
  base64ToPdfBytes,
  neutralizeClientContractText,
} from '../../lib/sign-starter-pdf.ts';
import type { SignFieldType } from '../../lib/sign-fields.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { ErrorText, isEmailAddress } from '../ui.tsx';

export const ONBOARDING_PACKET_MIN_TEMPLATES = 2;
export const ONBOARDING_PACKET_MAX_TEMPLATES = 5;

export interface Wave43eOnboardingStarterDef {
  readonly kind: SignStarterTemplateKind;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly defaultSelected: boolean;
  readonly matchKeywords: readonly string[];
}

export const WAVE43E_ONBOARDING_STARTERS: readonly Wave43eOnboardingStarterDef[] = [
  {
    kind: 'internal_employee_nda',
    labelVi: 'Cam kết bảo mật thông tin nhân sự',
    labelEn: 'Internal Employee NDA',
    defaultSelected: true,
    matchKeywords: ['bảo mật thông tin nhân sự', 'internal employee nda', 'employee nda'],
  },
  {
    kind: 'employee_asset_handover',
    labelVi: 'Biên bản bàn giao tài sản & thiết bị nhân viên',
    labelEn: 'Employee Asset Handover Minute',
    defaultSelected: true,
    matchKeywords: ['bàn giao tài sản', 'asset handover'],
  },
  {
    kind: 'company_handbook_ack',
    labelVi: 'Xác nhận đã đọc & tuân thủ Nội quy công ty',
    labelEn: 'Company Handbook / Policy Acknowledgement',
    defaultSelected: true,
    matchKeywords: ['nội quy công ty', 'company handbook', 'policy acknowledgement'],
  },
  {
    kind: 'internal_advance_request',
    labelVi: 'Đề nghị tạm ứng / thanh toán nội bộ',
    labelEn: 'Internal Advance / Expense Approval',
    defaultSelected: false,
    matchKeywords: ['tạm ứng', 'internal advance', 'expense approval'],
  },
  {
    kind: 'internal_signing_auth',
    labelVi: 'Giấy ủy quyền ký duyệt nội bộ có thời hạn',
    labelEn: 'Time-Bounded Internal Signing Authorization',
    defaultSelected: false,
    matchKeywords: ['ủy quyền ký duyệt nội bộ', 'internal signing authorization'],
  },
] as const;

export interface OnboardingTemplateOption {
  readonly optionId: string;
  readonly source: 'template' | 'starter';
  readonly templateId: string | null;
  readonly starterKind: SignStarterTemplateKind | null;
  readonly title: string;
  readonly isWave43eStarter: boolean;
  readonly defaultSelected: boolean;
}

export interface ParsedOnboardingEnvelopeTitle {
  readonly packetCode: string;
  readonly hireName: string;
  readonly docTitle: string;
  readonly expectedTotalDocs?: number | undefined;
}

export interface OnboardingPacketDocSummary {
  readonly envelopeId: string;
  readonly docTitle: string;
  readonly status: SignEnvelopeSummary['status'];
  readonly signedCount: number;
  readonly totalSigners: number;
  readonly updatedAt: string;
  readonly createdAt: string;
}

export interface OnboardingPacketGroup {
  readonly packetCode: string;
  readonly hireName: string;
  readonly hireEmail: string | null;
  readonly docs: readonly OnboardingPacketDocSummary[];
  readonly totalDocs: number;
  readonly completedDocs: number;
  readonly pendingDocs: number;
  readonly blockedDocs: number;
  readonly completionPct: number;
  readonly latestUpdatedAt: string;
}

export interface OnboardingRecipientIdentity {
  readonly name: string;
  readonly email: string | null;
  readonly phone: string | null;
}

export interface OnboardingBuiltRecipient {
  readonly roleKey: string;
  readonly name: string;
  readonly email: string | null;
  readonly phone: string | null;
  readonly deliveryMode: SignDeliveryMode;
  readonly requireEmailOtp: boolean;
}

export interface OnboardingSendDocOutcome {
  readonly optionId: string;
  readonly title: string;
  readonly status: 'sent' | 'draft' | 'failed';
  readonly envelopeId: string | null;
  readonly error: string | null;
}

function cleanSingleLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeMatchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .trim();
}

export function generateOnboardingPacketCode(now = new Date()): string {
  const year = String(now.getUTCFullYear()).slice(-2);
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(4);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let suffix = '';
  for (const byte of bytes) {
    suffix += alphabet[byte % alphabet.length];
  }
  return `ONB-${year}${month}${day}-${suffix}`;
}

export function buildOnboardingEnvelopeTitle(
  packetCode: string,
  hireName: string,
  docTitle: string,
  docIndex?: number,
  totalDocs?: number,
): string {
  const cleanCode = cleanSingleLine(packetCode).toUpperCase();
  const cleanHire = cleanSingleLine(hireName).slice(0, 80);
  const cleanDoc = cleanSingleLine(docTitle).slice(0, 160);
  const countSuffix =
    typeof docIndex === 'number' && typeof totalDocs === 'number' && totalDocs >= 2
      ? ` ${docIndex}/${totalDocs}`
      : '';
  return `[${cleanCode}${countSuffix}] ${cleanHire} - ${cleanDoc}`;
}

const ONBOARDING_TITLE_REGEX =
  /^\[(ONB-[A-Z0-9-]{4,24})(?:\s+\d+\/(\d+))?\]\s+([^[\]]{1,120}?)\s+-\s+(.{1,240})$/;

export function parseOnboardingEnvelopeTitle(title: string): ParsedOnboardingEnvelopeTitle | null {
  const trimmed = cleanSingleLine(title);
  const match = ONBOARDING_TITLE_REGEX.exec(trimmed);
  if (!match) return null;
  const packetCode = match[1]?.trim() ?? '';
  const totalRaw = match[2] ? Number.parseInt(match[2], 10) : undefined;
  const expectedTotalDocs =
    typeof totalRaw === 'number' && Number.isFinite(totalRaw) && totalRaw >= 2 && totalRaw <= 10
      ? totalRaw
      : undefined;
  const hireName = match[3]?.trim() ?? '';
  const docTitle = match[4]?.trim() ?? '';
  if (!packetCode || !hireName || !docTitle) return null;
  return {
    packetCode,
    hireName,
    docTitle,
    ...(expectedTotalDocs !== undefined ? { expectedTotalDocs } : {}),
  };
}

export function groupOnboardingPackets(
  envelopes: readonly SignEnvelopeSummary[],
): OnboardingPacketGroup[] {
  const byPacket = new Map<
    string,
    {
      packetCode: string;
      hireName: string;
      hireEmail: string | null;
      docs: OnboardingPacketDocSummary[];
      expectedTotalDocs: number;
      latestUpdatedAt: string;
    }
  >();

  for (const env of envelopes) {
    const parsed = parseOnboardingEnvelopeTitle(env.title);
    if (!parsed) continue;
    const key = parsed.packetCode;
    const existing = byPacket.get(key);

    const docItem: OnboardingPacketDocSummary = {
      envelopeId: env.id,
      docTitle: parsed.docTitle,
      status: env.status,
      signedCount: env.signerSummary.signed,
      totalSigners: env.signerSummary.total,
      updatedAt: env.updatedAt,
      createdAt: env.createdAt,
    };

    if (!existing) {
      byPacket.set(key, {
        packetCode: parsed.packetCode,
        hireName: parsed.hireName,
        hireEmail: null,
        docs: [docItem],
        expectedTotalDocs: parsed.expectedTotalDocs ?? 1,
        latestUpdatedAt: env.updatedAt,
      });
    } else {
      existing.docs.push(docItem);
      if (parsed.expectedTotalDocs && parsed.expectedTotalDocs > existing.expectedTotalDocs) {
        existing.expectedTotalDocs = parsed.expectedTotalDocs;
      }
      if (env.updatedAt > existing.latestUpdatedAt) {
        existing.latestUpdatedAt = env.updatedAt;
      }
    }
  }

  const groups: OnboardingPacketGroup[] = [];
  for (const entry of byPacket.values()) {
    const sortedDocs = [...entry.docs].sort((a, b) => a.docTitle.localeCompare(b.docTitle));
    let completedDocs = 0;
    let pendingDocs = 0;
    let blockedDocs = 0;
    for (const doc of sortedDocs) {
      if (doc.status === 'completed') {
        completedDocs += 1;
      } else if (doc.status === 'declined' || doc.status === 'expired' || doc.status === 'voided') {
        blockedDocs += 1;
      } else {
        pendingDocs += 1;
      }
    }
    const totalDocs = Math.max(sortedDocs.length, entry.expectedTotalDocs);
    const missingFromWindow = Math.max(0, totalDocs - sortedDocs.length);
    const effectivePendingDocs = pendingDocs + missingFromWindow;
    const completionPct = totalDocs > 0 ? Math.round((completedDocs / totalDocs) * 100) : 0;
    groups.push({
      packetCode: entry.packetCode,
      hireName: entry.hireName,
      hireEmail: entry.hireEmail,
      docs: sortedDocs,
      totalDocs,
      completedDocs,
      pendingDocs: effectivePendingDocs,
      blockedDocs,
      completionPct,
      latestUpdatedAt: entry.latestUpdatedAt,
    });
  }

  return groups.sort((a, b) => b.latestUpdatedAt.localeCompare(a.latestUpdatedAt));
}

export function buildOnboardingTemplateOptions(
  activeTemplates: readonly SignTemplateSummary[],
  locale: 'vi' | 'en',
): OnboardingTemplateOption[] {
  const usableTemplates = activeTemplates.filter((tpl) => tpl.status === 'active' && !tpl.archivedAt);
  const usedTemplateIds = new Set<string>();
  const options: OnboardingTemplateOption[] = [];

  for (const starter of WAVE43E_ONBOARDING_STARTERS) {
    const matched = usableTemplates.find((tpl) => {
      if (usedTemplateIds.has(tpl.id)) return false;
      const normTitle = normalizeMatchText(tpl.title);
      return starter.matchKeywords.some((kw) => normTitle.includes(normalizeMatchText(kw)));
    });
    if (matched) {
      usedTemplateIds.add(matched.id);
      // Keep the org's saved active template selectable as opt-in so customized templates are preserved,
      // while always offering the per-employee starter option as the default (never defaulting to a static
      // placeholder PDF containing "Nhân viên (Bên B)").
      options.push({
        optionId: `template:${matched.id}`,
        source: 'template',
        templateId: matched.id,
        starterKind: starter.kind,
        title: matched.title,
        isWave43eStarter: true,
        defaultSelected: false,
      });
    }
    options.push({
      optionId: `starter:${starter.kind}`,
      source: 'starter',
      templateId: null,
      starterKind: starter.kind,
      title: locale === 'en' ? starter.labelEn : starter.labelVi,
      isWave43eStarter: true,
      defaultSelected: starter.defaultSelected,
    });
  }

  for (const tpl of usableTemplates) {
    if (usedTemplateIds.has(tpl.id)) continue;
    const normTitle = normalizeMatchText(tpl.title);
    const matchedStarter = WAVE43E_ONBOARDING_STARTERS.find((starter) =>
      starter.matchKeywords.some((kw) => normTitle.includes(normalizeMatchText(kw))),
    );
    options.push({
      optionId: `template:${tpl.id}`,
      source: 'template',
      templateId: tpl.id,
      starterKind: matchedStarter?.kind ?? null,
      title: tpl.title,
      isWave43eStarter: Boolean(matchedStarter),
      defaultSelected: false,
    });
  }

  return options;
}

export function getDefaultSelectedOnboardingOptionIds(
  options: readonly OnboardingTemplateOption[],
): string[] {
  const defaults = options
    .filter((opt) => opt.defaultSelected)
    .slice(0, ONBOARDING_PACKET_MAX_TEMPLATES)
    .map((opt) => opt.optionId);
  if (defaults.length >= ONBOARDING_PACKET_MIN_TEMPLATES) {
    return defaults;
  }
  return options.slice(0, Math.min(3, options.length)).map((opt) => opt.optionId);
}

const EMPLOYEE_ROLE_HINTS = [
  'nhân viên',
  'nhân sự cam kết',
  'nhân sự được ủy quyền',
  'bên nhận',
  'người đề nghị',
  'bên b',
  'employee',
  'new hire',
  'staff',
  'party b',
];

const EMPLOYER_ROLE_HINTS = [
  'đại diện công ty',
  'người sử dụng lao động',
  'bên giao',
  'người phê duyệt',
  'người ủy quyền',
  'bên a',
  'employer',
  'company',
  'party a',
];

function sanitizeRecipientEmail(email: string | null | undefined): string | null {
  const trimmed = email?.trim() ?? '';
  if (!trimmed || trimmed.length > 254) return null;
  return isEmailAddress(trimmed) ? trimmed : null;
}

function sanitizeRecipientPhone(phone: string | null | undefined): string | null {
  const trimmed = phone?.trim() ?? '';
  if (trimmed.length < 6 || trimmed.length > 32) return null;
  return trimmed;
}

export function buildOnboardingTemplateRecipients(
  roles: readonly Pick<
    SignTemplateRoleRecord,
    'roleKey' | 'signerRole' | 'roleLabel' | 'routingOrder' | 'deliveryMode' | 'requireEmailOtp'
  >[],
  hire: OnboardingRecipientIdentity,
  companyRep: OnboardingRecipientIdentity | null,
  preferredDeliveryMode: SignDeliveryMode,
): OnboardingBuiltRecipient[] {
  const nonCcRoles = [...roles]
    .filter((role) => role.signerRole !== 'cc')
    .sort((a, b) => a.routingOrder - b.routingOrder);

  if (nonCcRoles.length === 0) {
    return [];
  }

  const safeHireEmail = sanitizeRecipientEmail(hire.email);
  const safeHirePhone = sanitizeRecipientPhone(hire.phone);
  const effectiveHireDelivery: SignDeliveryMode =
    preferredDeliveryMode === 'email' && safeHireEmail ? 'email' : 'link';

  if (nonCcRoles.length === 1) {
    const onlyRole = nonCcRoles[0]!;
    return [
      {
        roleKey: onlyRole.roleKey,
        name: hire.name,
        email: safeHireEmail,
        phone: safeHirePhone,
        deliveryMode: effectiveHireDelivery,
        requireEmailOtp: onlyRole.requireEmailOtp,
      },
    ];
  }

  // Pick which role belongs to the new hire: ignore employer-labelled roles first, then prefer explicit employee hints or r2.
  let employeeRoleIndex = nonCcRoles.findIndex((role) => {
    const label = normalizeMatchText(role.roleLabel);
    const isEmployerLabel = EMPLOYER_ROLE_HINTS.some((hint) => label.includes(normalizeMatchText(hint)));
    if (isEmployerLabel) return false;
    return EMPLOYEE_ROLE_HINTS.some((hint) => label.includes(normalizeMatchText(hint)));
  });
  if (employeeRoleIndex < 0) {
    const r2Index = nonCcRoles.findIndex((role) => role.roleKey.toLowerCase() === 'r2');
    employeeRoleIndex = r2Index >= 0 ? r2Index : nonCcRoles.length - 1;
  }

  const repName = companyRep?.name.trim() || hire.name;
  const safeRepEmail = sanitizeRecipientEmail(companyRep?.email);
  const safeRepPhone = sanitizeRecipientPhone(companyRep?.phone);
  const repDelivery: SignDeliveryMode =
    preferredDeliveryMode === 'email' && safeRepEmail ? 'email' : 'link';

  return nonCcRoles.map((role, index) => {
    const isEmployeeRole = index === employeeRoleIndex;
    if (isEmployeeRole) {
      return {
        roleKey: role.roleKey,
        name: hire.name,
        email: safeHireEmail,
        phone: safeHirePhone,
        deliveryMode: effectiveHireDelivery,
        requireEmailOtp: role.requireEmailOtp,
      };
    }
    return {
      roleKey: role.roleKey,
      name: repName,
      email: safeRepEmail,
      phone: safeRepPhone,
      deliveryMode: repDelivery,
      requireEmailOtp: role.requireEmailOtp,
    };
  });
}

export const ONBOARDING_STARTER_PLACEHOLDER_PARTY_B_NAMES: readonly string[] = [
  'Nhân viên (Bên B)',
  'Nhan vien (Ben B)',
  'Đối tác / Khách hàng (Bên B)',
  'Doi tac / Khach hang (Ben B)',
] as const;

const ONBOARDING_STARTER_SCOPE_BY_KIND: Readonly<
  Record<SignStarterTemplateKind, { readonly vi: string; readonly en: string; readonly partyARoleVi: string; readonly partyBRoleVi: string }>
> = {
  internal_employee_nda: {
    vi: 'Cam kết bảo mật danh sách khách hàng, bảng giá, mã nguồn, tài liệu kỹ thuật và thông tin tài chính nội bộ của doanh nghiệp.',
    en: 'Employee confidentiality undertaking covering customer lists, pricing, source code, technical documentation, and internal financial information.',
    partyARoleVi: 'BÊN A (Công ty / Employer)',
    partyBRoleVi: 'BÊN B (Nhân sự cam kết / Employee)',
  },
  employee_asset_handover: {
    vi: 'Bàn giao máy tính làm việc, phụ kiện và thẻ ra vào cho nhân viên sử dụng phục vụ công việc và hoàn trả nguyên trạng khi kết thúc.',
    en: 'Handover of company laptop, accessories, and access badge for work duties, to be returned in good condition upon offboarding.',
    partyARoleVi: 'BÊN A (Bên giao tài sản / Company)',
    partyBRoleVi: 'BÊN B (Bên nhận tài sản / Employee)',
  },
  company_handbook_ack: {
    vi: 'Xác nhận đã tiếp nhận, đọc hiểu và cam kết tuân thủ Nội quy lao động, chính sách làm việc và quy định bảo mật của công ty.',
    en: 'Acknowledgement of receipt, understanding, and compliance with the Company Handbook, workplace policies, and security rules.',
    partyARoleVi: 'BÊN A (Công ty / Employer)',
    partyBRoleVi: 'BÊN B (Nhân viên xác nhận / Employee)',
  },
  internal_advance_request: {
    vi: 'Đề nghị tạm ứng công tác phí hoặc thanh toán chi phí vận hành nội bộ, cam kết hoàn ứng và nộp đủ chứng từ kế toán đúng hạn.',
    en: 'Internal advance or operating expense request with commitment to settle and submit supporting accounting vouchers on time.',
    partyARoleVi: 'BÊN A (Người phê duyệt / Company Approver)',
    partyBRoleVi: 'BÊN B (Người đề nghị / Employee)',
  },
  internal_signing_auth: {
    vi: 'Ủy quyền ký duyệt phiếu chi nội bộ, biên bản bàn giao và đơn đặt hàng trong phạm vi và thời hạn xác định.',
    en: 'Time-bounded internal authorization to sign payment vouchers, handover minutes, and purchase orders within defined limits.',
    partyARoleVi: 'BÊN A (Người ủy quyền / Legal Representative)',
    partyBRoleVi: 'BÊN B (Nhân sự được ủy quyền / Authorized Employee)',
  },
  service_agreement: {
    vi: 'Cung cấp dịch vụ chuyên môn theo báo giá và lịch bàn giao đã thống nhất giữa hai bên.',
    en: 'Provision of professional services under the agreed scope and delivery schedule.',
    partyARoleVi: 'BÊN A (Bên thuê dịch vụ / Client)',
    partyBRoleVi: 'BÊN B (Bên cung cấp dịch vụ / Provider)',
  },
  office_house_lease: {
    vi: 'Cho thuê mặt bằng văn phòng / nhà ở để làm việc và kinh doanh hợp pháp theo hiện trạng bàn giao.',
    en: 'Lease of office or residential premises for lawful business and work use.',
    partyARoleVi: 'BÊN A (Bên cho thuê / Lessor)',
    partyBRoleVi: 'BÊN B (Bên thuê / Lessee)',
  },
  nda_mutual: {
    vi: 'Trao đổi thông tin kinh doanh, tài liệu kỹ thuật và báo giá phục vụ đánh giá cơ hội hợp tác giữa hai bên.',
    en: 'Mutual protection of confidential business, technical, and commercial information exchanged between both parties.',
    partyARoleVi: 'BÊN A (Bên tiết lộ / Party A)',
    partyBRoleVi: 'BÊN B (Bên nhận / Party B)',
  },
  acceptance_minutes: {
    vi: 'Nghiệm thu toàn bộ hạng mục công việc và sản phẩm bàn giao đạt chất lượng theo hợp đồng đã ký.',
    en: 'Acceptance of completed deliverables and work items under the underlying contract.',
    partyARoleVi: 'BÊN A (Bên nghiệm thu / Client)',
    partyBRoleVi: 'BÊN B (Bên bàn giao / Contractor)',
  },
  liquidation_minutes: {
    vi: 'Đối chiếu hoàn tất nghĩa vụ bàn giao, quyết toán công nợ và thanh lý hợp đồng giữa hai bên.',
    en: 'Final settlement of obligations, reconciliation of balances, and contract liquidation.',
    partyARoleVi: 'BÊN A (Bên giao / Party A)',
    partyBRoleVi: 'BÊN B (Bên nhận / Party B)',
  },
  freelancer_contract: {
    vi: 'Thực hiện độc lập các đầu việc chuyên môn theo mô tả công việc và tiến độ bàn giao đã thỏa thuận.',
    en: 'Independent execution of agreed deliverables and milestones.',
    partyARoleVi: 'BÊN A (Doanh nghiệp thuê khoán / Company)',
    partyBRoleVi: 'BÊN B (Cộng tác viên độc lập / Freelancer)',
  },
  goods_purchase: {
    vi: 'Mua bán, cung ứng hàng hóa đúng chủng loại, số lượng, chất lượng và lịch giao nhận theo đơn đặt hàng giữa hai bên.',
    en: 'Sale and delivery of goods matching agreed specifications, quantities, and schedule.',
    partyARoleVi: 'BÊN A (Bên mua / Buyer)',
    partyBRoleVi: 'BÊN B (Bên bán / Seller)',
  },
  business_cooperation: {
    vi: 'Hợp tác kinh doanh, phân phối sản phẩm hoặc làm đại lý thương mại, phân chia doanh thu/hoa hồng và đối soát định kỳ giữa hai bên.',
    en: 'Business cooperation and agency arrangement with periodic reconciliation.',
    partyARoleVi: 'BÊN A (Bên giao đại lý / Party A)',
    partyBRoleVi: 'BÊN B (Bên đại lý / Party B)',
  },
  combined_acceptance_liquidation: {
    vi: 'Nghiệm thu hoàn tất hạng mục bàn giao theo hợp đồng gốc, chốt số tiền quyết toán kèm hóa đơn GTGT và thanh lý hợp đồng.',
    en: 'Combined acceptance of deliverables, final settlement, and contract liquidation.',
    partyARoleVi: 'BÊN A (Bên nghiệm thu / Client)',
    partyBRoleVi: 'BÊN B (Bên bàn giao / Contractor)',
  },
};

function normalizePdfAsciiForMatch(raw: string): string {
  return neutralizeClientContractText(raw)
    .replace(/₫/g, 'VND')
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildOnboardingStarterDraftVariables(input: {
  readonly starterKind: SignStarterTemplateKind;
  readonly hireName: string;
  readonly companyName?: string | null | undefined;
  readonly companyTaxCode?: string | null | undefined;
  readonly companyAddress?: string | null | undefined;
  readonly companyRepName?: string | null | undefined;
  readonly packetCode?: string | null | undefined;
  readonly locale: 'vi' | 'en';
  readonly effectiveDate?: string | undefined;
}): SignContractDraftVariables {
  const cleanHireName = neutralizeClientContractText(input.hireName).slice(0, 200);
  if (!cleanHireName) {
    throw new Error('Selected employee name is required to render onboarding document.');
  }
  const cleanCompanyRep = input.companyRepName
    ? neutralizeClientContractText(input.companyRepName).slice(0, 160)
    : null;
  const cleanCompanyName = input.companyName
    ? neutralizeClientContractText(input.companyName).slice(0, 200)
    : '';
  if (!cleanCompanyName) {
    throw new Error('Organization name is required to render onboarding document.');
  }
  const partyAName = cleanCompanyName;
  const scopeMeta = ONBOARDING_STARTER_SCOPE_BY_KIND[input.starterKind];
  const effectiveDate =
    input.effectiveDate && /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveDate.trim())
      ? input.effectiveDate.trim()
      : vietnamToday();
  const contractNumber = input.packetCode
    ? neutralizeClientContractText(input.packetCode).slice(0, 80) || null
    : null;

  return {
    templateKind: input.starterKind,
    contractNumber,
    partyA: {
      name: partyAName,
      taxCode: input.companyTaxCode ? neutralizeClientContractText(input.companyTaxCode).slice(0, 32) || null : null,
      address: input.companyAddress ? neutralizeClientContractText(input.companyAddress).slice(0, 300) || null : null,
      representative: cleanCompanyRep || null,
    },
    partyB: {
      name: cleanHireName,
      taxCode: null,
      address: null,
      representative: null,
    },
    scopeSummary: input.locale === 'en' ? scopeMeta.en : scopeMeta.vi,
    contractValue: null,
    currency: 'VND',
    effectiveDate,
    expiryDate: null,
    customClauses: [],
  };
}

export function verifyOnboardingStarterDraftVariables(
  variables: SignContractDraftVariables,
  expectedHireName: string,
): void {
  const expected = neutralizeClientContractText(expectedHireName).slice(0, 200);
  const actual = neutralizeClientContractText(variables.partyB.name).slice(0, 200);
  if (!expected || !actual || actual !== expected) {
    throw new Error('Onboarding starter PDF variables do not match the selected employee name.');
  }
  const actualNorm = normalizeMatchText(actual);
  for (const placeholder of ONBOARDING_STARTER_PLACEHOLDER_PARTY_B_NAMES) {
    if (actualNorm === normalizeMatchText(placeholder)) {
      throw new Error('Onboarding starter PDF cannot use a placeholder Party B name.');
    }
  }
}

export function verifyOnboardingStarterPdfBytes(
  pdfBytes: Uint8Array,
  expectedHireName: string,
  options: { readonly requireAsciiNameMatch?: boolean } = {},
): void {
  if (pdfBytes.byteLength < 8) {
    throw new Error('Generated onboarding PDF is empty.');
  }
  const header = new TextDecoder('latin1').decode(pdfBytes.subarray(0, 5));
  if (header !== '%PDF-') {
    throw new Error('Generated onboarding document is not a valid PDF.');
  }
  const latin1Text = new TextDecoder('latin1').decode(pdfBytes);
  const utf8Text = new TextDecoder('utf-8', { fatal: false }).decode(pdfBytes);
  for (const placeholder of ONBOARDING_STARTER_PLACEHOLDER_PARTY_B_NAMES) {
    const escapedPlaceholder = placeholder
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
    if (
      latin1Text.includes(placeholder) ||
      latin1Text.includes(escapedPlaceholder) ||
      utf8Text.includes(placeholder) ||
      utf8Text.includes(escapedPlaceholder)
    ) {
      throw new Error('Generated onboarding PDF still contains placeholder Party B name.');
    }
  }
  if (options.requireAsciiNameMatch) {
    const asciiExpected = normalizePdfAsciiForMatch(expectedHireName).slice(0, 34);
    const pdfEscapedExpected = asciiExpected
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
    if (
      !asciiExpected ||
      (!latin1Text.includes(asciiExpected) && !latin1Text.includes(pdfEscapedExpected))
    ) {
      throw new Error('Generated onboarding PDF does not contain the selected employee name.');
    }
  }
}

export interface OnboardingDetectedTag {
  readonly pageNumber: number;
  readonly fieldType: SignFieldType;
  readonly roleKey: string;
  readonly required: boolean;
  readonly label?: string | null | undefined;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly wNorm: number;
  readonly hNorm: number;
}

export function buildOnboardingStarterFieldsFromDetectedTags(
  detectedTags: readonly OnboardingDetectedTag[],
  signers: { readonly partyASignerId: string; readonly partyBSignerId: string },
  fallbackPageCount: number,
  isVi: boolean,
): ReturnType<typeof buildBundleDraftEnvelopeFields> {
  const mapped: ReturnType<typeof buildBundleDraftEnvelopeFields> = [];
  for (let idx = 0; idx < detectedTags.length; idx += 1) {
    const tag = detectedTags[idx]!;
    const role = tag.roleKey.toLowerCase();
    if (role !== 'r1' && role !== 'r2') continue;
    const signerId = role === 'r1' ? signers.partyASignerId : signers.partyBSignerId;
    mapped.push({
      documentId: null,
      signerId,
      fieldKey: `d1_${role}_${tag.fieldType}_${idx + 1}`,
      fieldType: tag.fieldType,
      pageNumber: Math.max(1, Math.floor(tag.pageNumber)),
      xNorm: tag.xNorm,
      yNorm: tag.yNorm,
      wNorm: tag.wNorm,
      hNorm: tag.hNorm,
      label:
        tag.label?.trim() ||
        (tag.fieldType === 'signature'
          ? isVi
            ? 'Chữ ký'
            : 'Signature'
          : tag.fieldType === 'date'
            ? isVi
              ? 'Ngày ký'
              : 'Date signed'
            : isVi
              ? 'Họ và tên'
              : 'Full name'),
      required: tag.required,
      proposedByAi: false,
    });
  }
  if (mapped.length > 0) {
    return mapped;
  }
  return buildBundleDraftEnvelopeFields(
    [{ documentId: null, docIndex: 1, pageNumber: Math.max(1, Math.floor(fallbackPageCount)) }],
    signers,
    isVi,
  );
}

function readSignErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const rec = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof rec.code === 'string' && rec.code.length > 0) return rec.code;
  if (typeof rec.data?.code === 'string' && rec.data.code.length > 0) return rec.data.code;
  return null;
}

export async function sendOnboardingEnvelopeWithInspectRetry(input: {
  readonly envelopeId: string;
  readonly expectedTitle: string;
  readonly initialVersion: number;
  readonly targetSlug: string | null;
  readonly expectedSessionId?: string | null | undefined;
  readonly isScopeCurrent: () => boolean;
  readonly sendEnvelope: (
    envelopeId: string,
    options: { expectedVersion: number },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<unknown>;
  readonly getEnvelope: (
    envelopeId: string,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{
    readonly envelope: {
      readonly title: string;
      readonly status: string;
      readonly inspectStatus: string;
      readonly version: number;
    };
  }>;
  readonly maxAttempts?: number | undefined;
  readonly delayMs?: number | undefined;
}): Promise<'sent' | 'draft'> {
  const maxAttempts = input.maxAttempts ?? 4;
  const delayMs = input.delayMs ?? 1200;
  let currentVersion = input.initialVersion;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (!input.isScopeCurrent()) return 'draft';
    try {
      await input.sendEnvelope(
        input.envelopeId,
        { expectedVersion: currentVersion },
        input.targetSlug,
        input.expectedSessionId,
      );
      return 'sent';
    } catch (sendErr) {
      if (
        sendErr instanceof SignSessionMismatchError ||
        sendErr instanceof SignSessionUnverifiedError
      ) {
        throw sendErr;
      }
      const code = readSignErrorCode(sendErr);
      // Only retry when the server explicitly reports async PDF inspection is still pending.
      // Never auto-retry SIGN_VERSION_CONFLICT so concurrent edits by another user are never sent unreviewed.
      if (code !== 'SIGN_DOCUMENT_NOT_INSPECTED' || attempt === maxAttempts - 1) {
        return 'draft';
      }

      // Wait for async PDF inspection to finish, then re-read the envelope to pick up the inspection version bump.
      for (let poll = attempt; poll < maxAttempts - 1; poll += 1) {
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        if (!input.isScopeCurrent()) return 'draft';
        let latest: {
          readonly envelope: {
            readonly title: string;
            readonly status: string;
            readonly inspectStatus: string;
            readonly version: number;
          };
        };
        try {
          latest = await input.getEnvelope(
            input.envelopeId,
            input.targetSlug,
            input.expectedSessionId,
          );
        } catch (pollErr) {
          if (
            pollErr instanceof SignSessionMismatchError ||
            pollErr instanceof SignSessionUnverifiedError
          ) {
            throw pollErr;
          }
          if (poll === maxAttempts - 2) {
            return 'draft';
          }
          continue;
        }
        if (latest.envelope.status === 'sent') {
          return 'sent';
        }
        if (
          latest.envelope.status !== 'draft' ||
          latest.envelope.title !== input.expectedTitle ||
          latest.envelope.inspectStatus === 'failed'
        ) {
          return 'draft';
        }
        if (latest.envelope.inspectStatus === 'passed') {
          // Only accept a single-step inspection version bump (+0 or +1); larger jumps indicate concurrent edits.
          if (latest.envelope.version > currentVersion + 1) {
            return 'draft';
          }
          currentVersion = latest.envelope.version;
          break;
        }
        if (poll === maxAttempts - 2) {
          return 'draft';
        }
      }
    }
  }
  return 'draft';
}

export interface SendOnboardingStarterDocumentInput {
  readonly starterKind: SignStarterTemplateKind;
  readonly envelopeTitle: string;
  readonly packetCode: string;
  readonly hire: OnboardingRecipientIdentity;
  readonly companyRep: OnboardingRecipientIdentity | null;
  readonly companyRepName?: string | null | undefined;
  readonly companyName?: string | null | undefined;
  readonly companyTaxCode?: string | null | undefined;
  readonly companyAddress?: string | null | undefined;
  readonly deliveryMode: SignDeliveryMode;
  readonly locale: 'vi' | 'en';
  readonly targetSlug: string | null;
  readonly expectedSessionId?: string | null | undefined;
  readonly isScopeCurrent: () => boolean;
  readonly renderStarterContractPdf: (
    variables: SignContractDraftVariables,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ filename: string; pdfBase64: string; pageCount: number }>;
  readonly uploadPdf: (
    file: File,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ fileId: string }>;
  readonly createEnvelope: (
    input: { title: string; routingMode: 'parallel'; sourceFileId: string },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ envelopeId: string; version: number }>;
  readonly addSigner: (
    input: {
      envelopeId: string;
      routingOrder: number;
      signerRole: 'signer';
      roleLabel: string;
      name: string;
      email?: string | null;
      phone?: string | null;
      deliveryMode: SignDeliveryMode;
      requireEmailOtp: boolean;
    },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ signerId: string; version: number }>;
  readonly setFields: (
    envelopeId: string,
    fields: ReturnType<typeof buildBundleDraftEnvelopeFields>,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ version: number }>;
  readonly getEnvelope?: (
    envelopeId: string,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{
    readonly envelope: {
      readonly inspectStatus: string;
      readonly detectedTags?: readonly OnboardingDetectedTag[] | undefined;
    };
  }>;
  readonly inspectPollAttempts?: number | undefined;
  readonly inspectPollDelayMs?: number | undefined;
  readonly onEnvelopeCreated?: ((envelopeId: string) => void) | undefined;
}

export async function sendOnboardingStarterDocument(
  input: SendOnboardingStarterDocumentInput,
): Promise<
  | { cancelled: true }
  | { cancelled: false; envelopeId: string; version: number; fieldsAligned: boolean }
> {
  const draftVars = buildOnboardingStarterDraftVariables({
    starterKind: input.starterKind,
    hireName: input.hire.name,
    companyName: input.companyName,
    companyTaxCode: input.companyTaxCode,
    companyAddress: input.companyAddress,
    companyRepName:
      input.companyRepName !== undefined ? input.companyRepName : input.companyRep?.name,
    packetCode: input.packetCode,
    locale: input.locale,
  });
  verifyOnboardingStarterDraftVariables(draftVars, input.hire.name);

  if (!input.isScopeCurrent()) {
    return { cancelled: true };
  }

  let pdfBytes: Uint8Array;
  let filename = `${input.starterKind.replace(/_/g, '-')}-${draftVars.effectiveDate}.pdf`;
  let pageCount = 1;

  try {
    const rendered = await input.renderStarterContractPdf(
      draftVars,
      input.targetSlug,
      input.expectedSessionId,
    );
    pdfBytes = base64ToPdfBytes(rendered.pdfBase64);
    filename = rendered.filename;
    pageCount = Math.max(1, rendered.pageCount);
  } catch (err) {
    if (err instanceof SignSessionMismatchError || err instanceof SignSessionUnverifiedError) {
      throw err;
    }
    if (!input.isScopeCurrent()) {
      return { cancelled: true };
    }
    // Never fall back to a clause-less offline ASCII PDF for binding onboarding contracts.
    throw err;
  }

  // Verify the generated per-employee PDF content before uploading or sending.
  verifyOnboardingStarterPdfBytes(pdfBytes, input.hire.name);

  if (!input.isScopeCurrent()) {
    return { cancelled: true };
  }

  const copy = new Uint8Array(pdfBytes.byteLength);
  copy.set(pdfBytes);
  const pdfFile = new File([copy], filename, { type: 'application/pdf' });
  const uploaded = await input.uploadPdf(pdfFile, input.targetSlug, input.expectedSessionId);

  if (!input.isScopeCurrent()) {
    return { cancelled: true };
  }

  const created = await input.createEnvelope(
    {
      title: input.envelopeTitle,
      routingMode: 'parallel',
      sourceFileId: uploaded.fileId,
    },
    input.targetSlug,
    input.expectedSessionId,
  );
  input.onEnvelopeCreated?.(created.envelopeId);

  if (!input.isScopeCurrent()) {
    return { cancelled: true };
  }

  const scopeMeta = ONBOARDING_STARTER_SCOPE_BY_KIND[input.starterKind];
  const recipients = buildOnboardingTemplateRecipients(
    [
      {
        roleKey: 'r1',
        signerRole: 'signer',
        roleLabel: scopeMeta.partyARoleVi,
        routingOrder: 1,
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
      {
        roleKey: 'r2',
        signerRole: 'signer',
        roleLabel: scopeMeta.partyBRoleVi,
        routingOrder: 2,
        deliveryMode: input.deliveryMode,
        requireEmailOtp: false,
      },
    ],
    input.hire,
    input.companyRep ?? {
      name: draftVars.partyA.name,
      email: null,
      phone: null,
    },
    input.deliveryMode,
  );

  const partyARecipient = recipients[0]!;
  const partyBRecipient = recipients[1] ?? recipients[0]!;

  const partyASigner = await input.addSigner(
    {
      envelopeId: created.envelopeId,
      routingOrder: 1,
      signerRole: 'signer',
      roleLabel: scopeMeta.partyARoleVi,
      name: partyARecipient.name.slice(0, 200),
      email: partyARecipient.email,
      phone: partyARecipient.phone,
      deliveryMode: partyARecipient.deliveryMode,
      requireEmailOtp: partyARecipient.requireEmailOtp,
    },
    input.targetSlug,
    input.expectedSessionId,
  );

  if (!input.isScopeCurrent()) {
    return { cancelled: true };
  }

  const partyBSigner = await input.addSigner(
    {
      envelopeId: created.envelopeId,
      routingOrder: 2,
      signerRole: 'signer',
      roleLabel: scopeMeta.partyBRoleVi,
      name: partyBRecipient.name.slice(0, 200),
      email: partyBRecipient.email,
      phone: partyBRecipient.phone,
      deliveryMode: partyBRecipient.deliveryMode,
      requireEmailOtp: partyBRecipient.requireEmailOtp,
    },
    input.targetSlug,
    input.expectedSessionId,
  );

  if (!input.isScopeCurrent()) {
    return { cancelled: true };
  }

  // Wait briefly for server PDF inspection so we can place signature/date fields directly on the
  // rendered PDF's exact {{signature, r1/r2}} anchor tags (avoiding misalignment and inspection version races).
  let detectedTags: readonly OnboardingDetectedTag[] = [];
  if (input.getEnvelope) {
    const maxPolls = input.inspectPollAttempts ?? 8;
    const pollDelayMs = input.inspectPollDelayMs ?? 800;
    for (let poll = 0; poll < maxPolls; poll += 1) {
      if (!input.isScopeCurrent()) {
        return { cancelled: true };
      }
      try {
        const detail = await input.getEnvelope(
          created.envelopeId,
          input.targetSlug,
          input.expectedSessionId,
        );
        if (detail.envelope.inspectStatus === 'passed') {
          detectedTags = detail.envelope.detectedTags ?? [];
          break;
        }
        if (detail.envelope.inspectStatus === 'failed') {
          break;
        }
      } catch (pollErr) {
        if (
          pollErr instanceof SignSessionMismatchError ||
          pollErr instanceof SignSessionUnverifiedError
        ) {
          throw pollErr;
        }
      }
      if (poll < maxPolls - 1 && pollDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
      }
    }
  }

  if (!input.isScopeCurrent()) {
    return { cancelled: true };
  }

  if (input.getEnvelope && detectedTags.length === 0) {
    // Inspection did not finish within the poll window: leave the envelope as a clean draft without
    // placing fixed-blueprint boxes that might not match the rendered PDF's signature block.
    return {
      cancelled: false,
      envelopeId: created.envelopeId,
      version: partyBSigner.version,
      fieldsAligned: false,
    };
  }

  const fields = buildOnboardingStarterFieldsFromDetectedTags(
    detectedTags,
    { partyASignerId: partyASigner.signerId, partyBSignerId: partyBSigner.signerId },
    pageCount,
    input.locale === 'vi',
  );

  const fieldsRes = await input.setFields(
    created.envelopeId,
    fields,
    input.targetSlug,
    input.expectedSessionId,
  );

  return {
    cancelled: false,
    envelopeId: created.envelopeId,
    version: fieldsRes.version,
    fieldsAligned: detectedTags.length > 0,
  };
}

export function buildOnboardingReminderCopy(
  packet: OnboardingPacketGroup,
  locale: 'vi' | 'en',
): string {
  const unsignedDocs = packet.docs.filter((doc) => doc.status !== 'completed');
  if (locale === 'en') {
    if (unsignedDocs.length === 0) {
      return `Hi ${packet.hireName}, thank you for completing all ${packet.totalDocs} documents in onboarding packet ${packet.packetCode}.`;
    }
    const listText = unsignedDocs.map((doc, idx) => `${idx + 1}. ${doc.docTitle}`).join('\n');
    return [
      `Hi ${packet.hireName}, quick reminder for your onboarding packet (${packet.packetCode}).`,
      `Progress: ${packet.completedDocs}/${packet.totalDocs} signed.`,
      'Remaining documents to sign:',
      listText,
      'Please open your signing links to finish when convenient. Thank you!',
    ].join('\n');
  }

  if (unsignedDocs.length === 0) {
    return `Chào ${packet.hireName}, cảm ơn bạn đã hoàn tất đủ ${packet.totalDocs} tài liệu trong bộ hồ sơ nhận việc ${packet.packetCode}.`;
  }
  const listText = unsignedDocs.map((doc, idx) => `${idx + 1}. ${doc.docTitle}`).join('\n');
  return [
    `Chào ${packet.hireName}, nhắc nhẹ bạn hoàn tất bộ hồ sơ nhận việc (${packet.packetCode}).`,
    `Tiến độ hiện tại: đã ký ${packet.completedDocs}/${packet.totalDocs} tài liệu.`,
    'Các tài liệu còn chờ ký:',
    listText,
    'Bạn vui lòng mở link ký đã gửi để hoàn tất sớm giúp công ty nhé. Cảm ơn bạn!',
  ].join('\n');
}

export function buildVyOnboardingPacketPrompt(
  packet: OnboardingPacketGroup,
  locale: 'vi' | 'en',
): string {
  const unsignedNames = packet.docs
    .filter((doc) => doc.status !== 'completed')
    .map((doc) => `${doc.docTitle.slice(0, 60)} (${doc.status})`)
    .join(', ');
  const raw =
    locale === 'en'
      ? `Summarize onboarding packet ${packet.packetCode} for ${packet.hireName}: ${packet.completedDocs}/${packet.totalDocs} signed. Unsigned: ${unsignedNames || 'none'}. List 2-3 short follow-up bullets.`
      : `Tóm tắt bộ hồ sơ nhận việc ${packet.packetCode} của ${packet.hireName}: đã ký ${packet.completedDocs}/${packet.totalDocs}. Chưa ký: ${unsignedNames || 'không còn'}. Nêu ngắn gọn 2-3 ý cần nhắc ký.`;
  return raw.length > 480 ? `${raw.slice(0, 477)}...` : raw;
}

function getTeamRoleLabel(
  role: BulkTeamMemberCandidate['role'],
  t: ReturnType<typeof useTranslations<'sign.onboardingPacket'>>,
): string {
  if (role === 'owner') return t('roleOwner');
  if (role === 'admin') return t('roleAdmin');
  if (role === 'viewer') return t('roleViewer');
  return t('roleMember');
}

export interface OnboardingPacketDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  currentUser?: { name?: string | null; email?: string | null } | null | undefined;
  teamMembers?: readonly BulkTeamMemberCandidate[] | undefined;
  initialTemplates?: readonly SignTemplateSummary[] | undefined;
  onPacketSent?: (() => void | Promise<void>) | undefined;
}

export function OnboardingPacketDrawer({
  open,
  onOpenChange,
  slug,
  currentUser,
  teamMembers: propTeamMembers,
  initialTemplates,
  onPacketSent,
}: OnboardingPacketDrawerProps) {
  const t = useTranslations('sign.onboardingPacket');
  const rawLocale = useLocale();
  const locale: 'vi' | 'en' = rawLocale.startsWith('en') ? 'en' : 'vi';

  const hasOrgQuery = Boolean(
    (orpc as { org?: { get?: { queryOptions?: () => unknown } } }).org?.get?.queryOptions,
  );
  const orgMembersQuery = useQuery(
    hasOrgQuery
      ? {
          ...orpc.org.get.queryOptions(),
          enabled: open && propTeamMembers === undefined,
          retry: false,
        }
      : {
          queryKey: ['org', 'get', 'onboarding-packet-noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );

  const templatesQuery = useQuery({
    queryKey: ['sign', 'templates', 'onboarding-packet', slug],
    queryFn: () => signApi.listTemplates({ status: 'active', limit: 100 }),
    enabled: open && initialTemplates === undefined,
    retry: false,
  });

  const scopedOrgMembers =
    orgMembersQuery.data?.slug === slug ? (orgMembersQuery.data.members ?? []) : [];
  const normalizedRoster = useMemo(
    () => normalizeTeamMembers(propTeamMembers ?? scopedOrgMembers),
    [propTeamMembers, scopedOrgMembers],
  );
  const teamMembers = normalizedRoster.members;

  const activeTemplates = useMemo<readonly SignTemplateSummary[]>(
    () => initialTemplates ?? templatesQuery.data?.items ?? [],
    [initialTemplates, templatesQuery.data?.items],
  );

  const templateOptions = useMemo(
    () => buildOnboardingTemplateOptions(activeTemplates, locale),
    [activeTemplates, locale],
  );

  const [hireSource, setHireSource] = useState<'team' | 'manual'>(() =>
    teamMembers.length > 0 ? 'team' : 'manual',
  );
  const [hasToggledHireSource, setHasToggledHireSource] = useState(false);
  const [teamSearch, setTeamSearch] = useState('');
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [hireName, setHireName] = useState('');
  const [hireEmail, setHireEmail] = useState('');
  const [hirePhone, setHirePhone] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<SignDeliveryMode>('email');
  const [companyRepName, setCompanyRepName] = useState(currentUser?.name?.trim() || '');
  const [companyRepEmail, setCompanyRepEmail] = useState(currentUser?.email?.trim() || '');
  const [selectedOptionIds, setSelectedOptionIds] = useState<string[]>(() =>
    getDefaultSelectedOnboardingOptionIds(templateOptions),
  );
  const [hasCustomizedTemplates, setHasCustomizedTemplates] = useState(false);
  const [packetCode, setPacketCode] = useState(() => generateOnboardingPacketCode());
  const [sendingState, setSendingState] = useState<{ current: number; total: number; title: string } | null>(null);
  const [sendResult, setSendResult] = useState<{
    packetCode: string;
    hireName: string;
    hireEmail: string | null;
    outcomes: OnboardingSendDocOutcome[];
  } | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const sendingLockRef = useRef(false);

  // Reset all org-scoped drawer state when switching workspace slug.
  useEffect(() => {
    setSelectedMemberId(null);
    setTeamSearch('');
    setHireName('');
    setHireEmail('');
    setHirePhone('');
    setHasCustomizedTemplates(false);
    setHasToggledHireSource(false);
    setSendResult(null);
    setSubmitError(null);
    setPacketCode(generateOnboardingPacketCode());
  }, [slug]);

  // Clear previous completion summary and generate a fresh packet code whenever reopened.
  useEffect(() => {
    if (open && sendResult) {
      setSendResult(null);
      setSubmitError(null);
      setPacketCode(generateOnboardingPacketCode());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Default to team picker once workspace members finish loading, unless user already chose a mode.
  useEffect(() => {
    if (!hasToggledHireSource && teamMembers.length > 0 && hireSource !== 'team') {
      setHireSource('team');
    }
  }, [hasToggledHireSource, hireSource, teamMembers.length]);

  useEffect(() => {
    if (!hasCustomizedTemplates) {
      setSelectedOptionIds(getDefaultSelectedOnboardingOptionIds(templateOptions));
    }
  }, [hasCustomizedTemplates, templateOptions]);

  useEffect(() => {
    if (!companyRepName && currentUser?.name?.trim()) {
      setCompanyRepName(currentUser.name.trim());
    }
    if (!companyRepEmail && currentUser?.email?.trim()) {
      setCompanyRepEmail(currentUser.email.trim());
    }
  }, [companyRepEmail, companyRepName, currentUser?.email, currentUser?.name]);

  const filteredMembers = useMemo(
    () => filterTeamMembers(teamMembers, { role: 'all', search: teamSearch }),
    [teamMembers, teamSearch],
  );

  const selectedOptions = useMemo(() => {
    const idSet = new Set(selectedOptionIds);
    return templateOptions.filter((opt) => idSet.has(opt.optionId));
  }, [selectedOptionIds, templateOptions]);

  const trimmedHireName = cleanSingleLine(hireName);
  const trimmedHireEmail = cleanSingleLine(hireEmail);
  const trimmedHirePhone = cleanSingleLine(hirePhone);
  const isHireNameValid = trimmedHireName.length > 0;
  const isHireEmailValid =
    deliveryMode === 'link' || (trimmedHireEmail.length > 0 && isEmailAddress(trimmedHireEmail));
  const isTemplateCountValid =
    selectedOptions.length >= ONBOARDING_PACKET_MIN_TEMPLATES &&
    selectedOptions.length <= ONBOARDING_PACKET_MAX_TEMPLATES;
  const canSubmit = isHireNameValid && isHireEmailValid && isTemplateCountValid && !sendingState;

  const handleSelectTeamMember = (member: BulkTeamMemberCandidate) => {
    setSelectedMemberId(member.userId);
    setHireName(resolveTeamMemberDisplayName(member, true));
    setHireEmail(member.email.trim());
    setSubmitError(null);
  };

  const handleToggleOption = (optionId: string) => {
    setHasCustomizedTemplates(true);
    setSelectedOptionIds((prev) => {
      if (prev.includes(optionId)) {
        return prev.filter((id) => id !== optionId);
      }
      if (prev.length >= ONBOARDING_PACKET_MAX_TEMPLATES) {
        return prev;
      }
      return [...prev, optionId];
    });
  };

  const handleResetDefaults = () => {
    setHasCustomizedTemplates(false);
    setSelectedOptionIds(getDefaultSelectedOnboardingOptionIds(templateOptions));
  };

  const handleResetForAnother = () => {
    setSendResult(null);
    setSubmitError(null);
    setSelectedMemberId(null);
    setHireName('');
    setHireEmail('');
    setHirePhone('');
    setPacketCode(generateOnboardingPacketCode());
  };

  const handleSendPacket = async () => {
    if (!canSubmit || sendingLockRef.current) return;
    sendingLockRef.current = true;
    setSubmitError(null);
    const targetSlug = slug;
    const pinnedClient =
      targetSlug && typeof clientForOrg === 'function' ? clientForOrg(targetSlug) : null;
    const isStillActiveOrg = () => {
      if (typeof getCurrentOrg !== 'function') return true;
      const liveOrg = getCurrentOrg();
      return targetSlug ? liveOrg === targetSlug : !liveOrg;
    };
    const activeCode = packetCode || generateOnboardingPacketCode();
    const outcomes: OnboardingSendDocOutcome[] = [];
    const hireIdentity: OnboardingRecipientIdentity = {
      name: trimmedHireName,
      email: trimmedHireEmail || null,
      phone: trimmedHirePhone || null,
    };
    let resolvedOrgMeta: {
      name?: string | null;
      taxCode?: string | null;
      address?: string | null;
    } | null =
      orgMembersQuery.data?.slug === slug
        ? (orgMembersQuery.data as { name?: string | null; taxCode?: string | null; address?: string | null })
        : null;
    const describePacketError = (err: unknown): string =>
      formatSignSessionError(err, locale) ?? errorMessage(err);

    try {
      let pinnedSessionId: string | null | undefined;
      try {
        pinnedSessionId = (await readVerifiedSession()).sessionId;
      } catch (err) {
        if (err instanceof SignSessionMismatchError || err instanceof SignSessionUnverifiedError) {
          setSubmitError(describePacketError(err));
          return;
        }
        pinnedSessionId = undefined;
      }

      const hasStarterOption = selectedOptions.some(
        (opt) => !opt.templateId && Boolean(opt.starterKind),
      );
      if (hasStarterOption && !resolvedOrgMeta?.name?.trim() && pinnedClient) {
        const fetchedOrg = await pinnedClient.org.get();
        if (!isStillActiveOrg()) return;
        if (fetchedOrg?.slug === targetSlug) {
          resolvedOrgMeta = fetchedOrg as {
            name?: string | null;
            taxCode?: string | null;
            address?: string | null;
          };
        }
      }
      if (hasStarterOption && !resolvedOrgMeta?.name?.trim()) {
        setSubmitError(
          locale === 'en'
            ? 'Could not load your organization name. Please reload and try again.'
            : 'Chưa tải được tên doanh nghiệp của bạn. Vui lòng tải lại trang và thử lại.',
        );
        return;
      }

      const companyRepFallbackName =
        resolvedOrgMeta?.name?.trim() ||
        (locale === 'en' ? 'Company Representative' : 'Đại diện công ty');
      const repIdentity: OnboardingRecipientIdentity | null =
        companyRepName.trim() || companyRepEmail.trim()
          ? {
              name: companyRepName.trim() || companyRepFallbackName,
              email: companyRepEmail.trim() || null,
              phone: null,
            }
          : null;

      const fetchPinnedEnvelope = (
        envId: string,
        orgSlugArg?: string | null,
        sessionArg?: string | null,
      ) => {
        if (sessionArg !== undefined) {
          return signApi.getEnvelope(envId, orgSlugArg, sessionArg);
        }
        if (pinnedClient) {
          return pinnedClient.sign.envelope.get({ envelopeId: envId });
        }
        return signApi.getEnvelope(envId);
      };

      const sendWithInspectRetry = (
        envelopeId: string,
        expectedTitle: string,
        expectedVersion: number,
      ): Promise<'sent' | 'draft'> =>
        sendOnboardingEnvelopeWithInspectRetry({
          envelopeId,
          expectedTitle,
          initialVersion: expectedVersion,
          targetSlug,
          expectedSessionId: pinnedSessionId,
          isScopeCurrent: isStillActiveOrg,
          sendEnvelope: (envId, opts, orgSlugArg, sessionArg) => {
            if (sessionArg !== undefined) {
              return signApi.sendEnvelope(envId, opts, orgSlugArg, sessionArg);
            }
            if (pinnedClient) {
              return pinnedClient.sign.envelope.send({
                envelopeId: envId,
                expectedVersion: opts.expectedVersion,
              });
            }
            return signApi.sendEnvelope(envId, opts);
          },
          getEnvelope: fetchPinnedEnvelope,
        });

      let abortedBySessionError = false;
      for (let idx = 0; idx < selectedOptions.length; idx += 1) {
        if (!isStillActiveOrg()) break;
        const option = selectedOptions[idx]!;
        setSendingState({
          current: idx + 1,
          total: selectedOptions.length,
          title: option.title,
        });
        let createdEnvelopeIdForDoc: string | null = null;
        try {
          const envelopeTitle = buildOnboardingEnvelopeTitle(
            activeCode,
            trimmedHireName,
            option.title,
            idx + 1,
            selectedOptions.length,
          );

          if (!option.templateId && option.starterKind) {
            // Uninstalled Wave 43E starter: render a per-employee PDF populated with the selected
            // employee's name in Party B (never a static placeholder template with "Nhân viên (Bên B)").
            const createdStarter = await sendOnboardingStarterDocument({
              starterKind: option.starterKind,
              envelopeTitle,
              packetCode: activeCode,
              hire: hireIdentity,
              companyRep: repIdentity,
              companyRepName: companyRepName.trim() || null,
              companyName: resolvedOrgMeta?.name ?? null,
              companyTaxCode: resolvedOrgMeta?.taxCode ?? null,
              companyAddress: resolvedOrgMeta?.address ?? null,
              deliveryMode,
              locale,
              targetSlug,
              expectedSessionId: pinnedSessionId,
              isScopeCurrent: isStillActiveOrg,
              renderStarterContractPdf: (variables, orgSlugArg, sessionArg) =>
                signApi.renderStarterContractPdf(variables, orgSlugArg, sessionArg),
              uploadPdf: (file, orgSlugArg, sessionArg) =>
                uploadSignPdf(file, orgSlugArg, sessionArg),
              createEnvelope: (payload, orgSlugArg, sessionArg) =>
                signApi.createEnvelope(payload, orgSlugArg, sessionArg),
              addSigner: (payload, orgSlugArg, sessionArg) =>
                signApi.addSigner(payload, orgSlugArg, sessionArg),
              setFields: (envelopeId, fields, orgSlugArg, sessionArg) =>
                signApi.setFields(envelopeId, fields, orgSlugArg, sessionArg),
              getEnvelope: fetchPinnedEnvelope,
              onEnvelopeCreated: (id) => {
                createdEnvelopeIdForDoc = id;
              },
            });
            if (createdStarter.cancelled) {
              if (!isStillActiveOrg()) break;
              throw new SignSessionMismatchError();
            }
            // Only auto-send when signature/date fields were aligned to the rendered PDF's detected anchor tags
            // and the starter kind does not require user-entered monetary limits (advance request / signing auth).
            const requiresDraftReview =
              option.starterKind === 'internal_advance_request' ||
              option.starterKind === 'internal_signing_auth';
            const finalStatus =
              createdStarter.fieldsAligned && !requiresDraftReview
                ? await sendWithInspectRetry(
                    createdStarter.envelopeId,
                    envelopeTitle,
                    createdStarter.version,
                  )
                : 'draft';
            outcomes.push({
              optionId: option.optionId,
              title: option.title,
              status: finalStatus,
              envelopeId: createdStarter.envelopeId,
              error: null,
            });
            continue;
          }

          if (!option.templateId) {
            throw new Error('Template could not be resolved');
          }
          if (!isStillActiveOrg()) break;

          // Explicitly active org templates (published via Template Studio) are instantiated as saved
          // so customized legal text, fields, OTP settings, and internal approvers are never overridden.
          const templateDetail =
            pinnedSessionId !== undefined
              ? await signApi.getTemplate(option.templateId, targetSlug, pinnedSessionId)
              : pinnedClient
                ? await pinnedClient.sign.template.get({ templateId: option.templateId })
                : await signApi.getTemplate(option.templateId);

          const recipients = buildOnboardingTemplateRecipients(
            templateDetail.roles,
            hireIdentity,
            repIdentity,
            deliveryMode,
          );
          // Instantiate as draft first so freshly installed starter PDFs waiting for async inspection still yield a draft envelope.
          const instantiateInput = {
            templateId: option.templateId,
            title: envelopeTitle,
            autoSend: false,
            recipients,
          };
          const inst =
            pinnedSessionId !== undefined
              ? await signApi.instantiateTemplate(instantiateInput, targetSlug, pinnedSessionId)
              : pinnedClient
                ? await pinnedClient.sign.template.instantiate(instantiateInput)
                : await signApi.instantiateTemplate(instantiateInput);
          createdEnvelopeIdForDoc = inst.envelopeId;

          const finalStatus =
            inst.status === 'sent'
              ? 'sent'
              : option.starterKind !== null
                ? 'draft'
                : await sendWithInspectRetry(inst.envelopeId, envelopeTitle, inst.version);

          outcomes.push({
            optionId: option.optionId,
            title: option.title,
            status: finalStatus,
            envelopeId: inst.envelopeId,
            error: null,
          });
        } catch (docErr) {
          if (
            docErr instanceof SignSessionMismatchError ||
            docErr instanceof SignSessionUnverifiedError
          ) {
            if (!isStillActiveOrg()) break;
            const errMsg = describePacketError(docErr);
            setSubmitError(errMsg);
            abortedBySessionError = true;
            outcomes.push({
              optionId: option.optionId,
              title: option.title,
              status: 'failed',
              envelopeId: createdEnvelopeIdForDoc,
              error: errMsg,
            });
            for (let rem = idx + 1; rem < selectedOptions.length; rem += 1) {
              const remaining = selectedOptions[rem]!;
              outcomes.push({
                optionId: remaining.optionId,
                title: remaining.title,
                status: 'failed',
                envelopeId: null,
                error: errMsg,
              });
            }
            break;
          }
          outcomes.push({
            optionId: option.optionId,
            title: option.title,
            status: 'failed',
            envelopeId: createdEnvelopeIdForDoc,
            error: describePacketError(docErr),
          });
        }
      }

      if (!isStillActiveOrg()) return;
      setSendResult({
        packetCode: activeCode,
        hireName: trimmedHireName,
        hireEmail: trimmedHireEmail || null,
        outcomes,
      });

      const hasCreatedEnvelopes = outcomes.some((o) => Boolean(o.envelopeId));
      if (!abortedBySessionError) {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
          queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] }),
        ]);
        if (onPacketSent) {
          await onPacketSent();
        }
      } else if (hasCreatedEnvelopes) {
        await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      }
    } catch (err) {
      if (isStillActiveOrg()) {
        setSubmitError(describePacketError(err));
      }
    } finally {
      sendingLockRef.current = false;
      setSendingState(null);
    }
  };

  const handleCopyResultReminder = async () => {
    if (!sendResult) return;
    const syntheticGroup: OnboardingPacketGroup = {
      packetCode: sendResult.packetCode,
      hireName: sendResult.hireName,
      hireEmail: sendResult.hireEmail,
      docs: sendResult.outcomes
        .filter((o) => o.status !== 'failed')
        .map((o) => ({
          envelopeId: o.envelopeId ?? o.optionId,
          docTitle: o.title,
          status: o.status === 'sent' ? 'sent' : 'draft',
          signedCount: 0,
          totalSigners: 2,
          updatedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
        })),
      totalDocs: sendResult.outcomes.filter((o) => o.status !== 'failed').length,
      completedDocs: 0,
      pendingDocs: sendResult.outcomes.filter((o) => o.status !== 'failed').length,
      blockedDocs: 0,
      completionPct: 0,
      latestUpdatedAt: new Date().toISOString(),
    };
    const copied = await copyTextToClipboard(buildOnboardingReminderCopy(syntheticGroup, locale));
    toast(
      copied
        ? t('reminderCopiedToast', { name: sendResult.hireName })
        : t('reminderCopyFailedToast'),
      copied ? 'success' : 'error',
    );
  };

  const failedCount = sendResult ? sendResult.outcomes.filter((o) => o.status === 'failed').length : 0;
  const readyCount = sendResult ? sendResult.outcomes.filter((o) => o.status !== 'failed').length : 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] w-full max-w-2xl overflow-y-auto"
        closeLabel={t('closeButton')}
        data-testid="sign-onboarding-packet-drawer"
      >
        <DialogHeader>
          <DialogTitle>{t('drawerTitle')}</DialogTitle>
          <DialogDescription>{t('drawerDescription')}</DialogDescription>
        </DialogHeader>

        {sendResult ? (
          <div className="space-y-4 py-2" data-testid="sign-onboarding-packet-result">
            <Alert>
              <AlertDescription className="space-y-1">
                <p className="font-medium text-foreground">
                  {failedCount > 0
                    ? t('resultPartialHeading', {
                        code: sendResult.packetCode,
                        failed: String(failedCount),
                      })
                    : t('resultHeading', { code: sendResult.packetCode })}
                </p>
                <p className="text-sm text-muted-foreground">
                  {t('resultSummary', {
                    sent: String(readyCount),
                    total: String(sendResult.outcomes.length),
                    name: sendResult.hireName,
                  })}
                </p>
              </AlertDescription>
            </Alert>

            <div className="space-y-2">
              {sendResult.outcomes.map((outcome) => (
                <div
                  key={outcome.optionId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="truncate text-sm font-medium text-foreground">{outcome.title}</p>
                    {outcome.error ? (
                      <p className="text-xs text-destructive">{outcome.error}</p>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge
                      variant={
                        outcome.status === 'sent'
                          ? 'success'
                          : outcome.status === 'draft'
                            ? 'secondary'
                            : 'destructive'
                      }
                    >
                      {outcome.status === 'sent'
                        ? t('resultStatusSent')
                        : outcome.status === 'draft'
                          ? t('resultStatusDraft')
                          : t('resultStatusFailed')}
                    </Badge>
                    {outcome.envelopeId ? (
                      <Link
                        to="/$slug/sign/envelopes/$id"
                        params={{ slug, id: outcome.envelopeId }}
                        className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                      >
                        {t('openEnvelopeLink')}
                      </Link>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>

            <DialogFooter className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => {
                    void handleCopyResultReminder();
                  }}
                  data-testid="sign-onboarding-result-copy-reminder-btn"
                >
                  {t('copyReminderButton')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  onClick={handleResetForAnother}
                >
                  {t('sendAnotherButton')}
                </Button>
              </div>
              <Button
                type="button"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
              >
                {t('closeButton')}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-5 py-2">
            {/* Step 1: Select 1 new hire */}
            <section className="space-y-3" aria-labelledby="sign-onboarding-step-hire">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="sign-onboarding-step-hire" className="text-sm font-semibold text-foreground">
                  {t('stepHireTitle')}
                </h3>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('stepHireTitle')}>
                  <Button
                    type="button"
                    size="sm"
                    variant={hireSource === 'team' ? 'default' : 'outline'}
                    className="min-h-11"
                    onClick={() => {
                      setHasToggledHireSource(true);
                      setHireSource('team');
                    }}
                    aria-pressed={hireSource === 'team'}
                    data-testid="sign-onboarding-source-team-btn"
                  >
                    {t('sourceTeam')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={hireSource === 'manual' ? 'default' : 'outline'}
                    className="min-h-11"
                    onClick={() => {
                      setHasToggledHireSource(true);
                      setHireSource('manual');
                    }}
                    aria-pressed={hireSource === 'manual'}
                    data-testid="sign-onboarding-source-manual-btn"
                  >
                    {t('sourceManual')}
                  </Button>
                </div>
              </div>

              {hireSource === 'team' ? (
                <div className="space-y-2.5 rounded-lg border border-border bg-card p-3">
                  <div className="space-y-1">
                    <Label htmlFor="sign-onboarding-team-search">{t('teamSearchLabel')}</Label>
                    <Input
                      id="sign-onboarding-team-search"
                      className="min-h-11"
                      value={teamSearch}
                      onChange={(e) => setTeamSearch(e.target.value)}
                      placeholder={t('teamSearchPlaceholder')}
                      data-testid="sign-onboarding-team-search"
                    />
                  </div>
                  {teamMembers.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('teamEmpty')}</p>
                  ) : filteredMembers.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('teamNoMatch')}</p>
                  ) : (
                    <div
                      className="max-h-48 space-y-1.5 overflow-y-auto pr-1"
                      data-testid="sign-onboarding-team-list"
                    >
                      {filteredMembers.map((member) => {
                        const isSelected = selectedMemberId === member.userId;
                        const displayName = resolveTeamMemberDisplayName(member, true) || member.email;
                        return (
                          <Button
                            key={member.userId}
                            type="button"
                            variant={isSelected ? 'secondary' : 'outline'}
                            className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2 text-left"
                            onClick={() => handleSelectTeamMember(member)}
                            aria-pressed={isSelected}
                            data-testid={`sign-onboarding-team-member-${member.userId}`}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="truncate font-medium text-foreground">{displayName}</span>
                              <Badge variant="outline" className="shrink-0 text-xs">
                                {getTeamRoleLabel(member.role, t)}
                              </Badge>
                            </span>
                            <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                              <span className="hidden max-w-44 truncate sm:inline">{member.email}</span>
                              {isSelected ? (
                                <Badge variant="default" className="text-xs">
                                  {t('selectedHireBadge')}
                                </Badge>
                              ) : null}
                            </span>
                          </Button>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="sign-onboarding-hire-name">{t('hireNameLabel')}</Label>
                  <Input
                    id="sign-onboarding-hire-name"
                    className="min-h-11"
                    value={hireName}
                    onChange={(e) => setHireName(e.target.value)}
                    placeholder={t('hireNamePlaceholder')}
                    data-testid="sign-onboarding-hire-name"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="sign-onboarding-hire-email">{t('hireEmailLabel')}</Label>
                  <Input
                    id="sign-onboarding-hire-email"
                    type="email"
                    className="min-h-11"
                    value={hireEmail}
                    onChange={(e) => setHireEmail(e.target.value)}
                    placeholder={t('hireEmailPlaceholder')}
                    data-testid="sign-onboarding-hire-email"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="sign-onboarding-hire-phone">{t('hirePhoneLabel')}</Label>
                  <Input
                    id="sign-onboarding-hire-phone"
                    className="min-h-11"
                    value={hirePhone}
                    onChange={(e) => setHirePhone(e.target.value)}
                    placeholder={t('hirePhonePlaceholder')}
                    data-testid="sign-onboarding-hire-phone"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="sign-onboarding-delivery-mode">{t('deliveryModeLabel')}</Label>
                  <NativeSelect
                    id="sign-onboarding-delivery-mode"
                    className="min-h-11"
                    value={deliveryMode}
                    onChange={(e) => setDeliveryMode(e.target.value as SignDeliveryMode)}
                    data-testid="sign-onboarding-delivery-mode"
                  >
                    <NativeSelectOption value="email">{t('deliveryEmail')}</NativeSelectOption>
                    <NativeSelectOption value="link">{t('deliveryLinkOnly')}</NativeSelectOption>
                  </NativeSelect>
                </div>
              </div>

              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <p className="text-xs font-medium text-foreground">{t('companyRepTitle')}</p>
                <p className="mb-2 text-xs text-muted-foreground">{t('companyRepHint')}</p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="sign-onboarding-rep-name">{t('companyRepNameLabel')}</Label>
                    <Input
                      id="sign-onboarding-rep-name"
                      className="min-h-11"
                      value={companyRepName}
                      onChange={(e) => setCompanyRepName(e.target.value)}
                      data-testid="sign-onboarding-rep-name"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sign-onboarding-rep-email">{t('companyRepEmailLabel')}</Label>
                    <Input
                      id="sign-onboarding-rep-email"
                      type="email"
                      className="min-h-11"
                      value={companyRepEmail}
                      onChange={(e) => setCompanyRepEmail(e.target.value)}
                      data-testid="sign-onboarding-rep-email"
                    />
                  </div>
                </div>
              </div>
            </section>

            {/* Step 2: Select 2-5 templates */}
            <section className="space-y-3 border-t border-border pt-4" aria-labelledby="sign-onboarding-step-templates">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 id="sign-onboarding-step-templates" className="text-sm font-semibold text-foreground">
                    {t('stepTemplatesTitle')}
                  </h3>
                  <p className="text-xs text-muted-foreground" aria-live="polite" data-testid="sign-onboarding-template-count">
                    {t('selectedCountSummary', { count: String(selectedOptions.length) })}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11"
                  onClick={handleResetDefaults}
                  data-testid="sign-onboarding-reset-defaults-btn"
                >
                  {t('resetDefaultsButton')}
                </Button>
              </div>

              {templatesQuery.isLoading ? (
                <p className="text-xs text-muted-foreground">{t('templatesLoading')}</p>
              ) : null}

              <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1" data-testid="sign-onboarding-template-list">
                {templateOptions.map((option) => {
                  const isChecked = selectedOptionIds.includes(option.optionId);
                  const isCapReached = !isChecked && selectedOptionIds.length >= ONBOARDING_PACKET_MAX_TEMPLATES;
                  const checkboxId = `sign-onboarding-opt-${option.optionId.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
                  return (
                    <label
                      key={option.optionId}
                      htmlFor={checkboxId}
                      className={cn(
                        'flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm hover:bg-muted/30',
                        isCapReached ? 'opacity-60' : '',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-3">
                        <Checkbox
                          id={checkboxId}
                          checked={isChecked}
                          disabled={isCapReached}
                          onCheckedChange={() => handleToggleOption(option.optionId)}
                          data-testid={`sign-onboarding-template-checkbox-${option.optionId}`}
                        />
                        <span className="min-w-0 truncate font-medium text-foreground">{option.title}</span>
                      </span>
                      <Badge variant={option.source === 'starter' ? 'secondary' : 'outline'} className="shrink-0 text-xs">
                        {option.source === 'starter' ? t('starterBadge') : t('installedBadge')}
                      </Badge>
                    </label>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                <span>{t('packetPreviewLabel')}</span>
                <span className="font-mono text-foreground" data-testid="sign-onboarding-packet-code">
                  {packetCode}
                </span>
              </div>
            </section>

            {/* Validation hints */}
            {!isHireNameValid ? (
              <p className="text-xs text-muted-foreground">{t('validationNeedHireName')}</p>
            ) : !isHireEmailValid ? (
              <p className="text-xs text-destructive">{t('validationNeedHireEmail')}</p>
            ) : !isTemplateCountValid ? (
              <p className="text-xs text-destructive">{t('validationTemplateRange')}</p>
            ) : null}

            {sendingState ? (
              <Alert data-testid="sign-onboarding-sending-alert">
                <AlertDescription>
                  {t('sendingProgress', {
                    current: String(sendingState.current),
                    total: String(sendingState.total),
                    title: sendingState.title,
                  })}
                </AlertDescription>
              </Alert>
            ) : null}

            {submitError ? <ErrorText>{submitError}</ErrorText> : null}

            <DialogFooter className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={Boolean(sendingState)}
                onClick={() => onOpenChange(false)}
              >
                {t('cancelButton')}
              </Button>
              <Button
                type="button"
                className="min-h-11"
                disabled={!canSubmit}
                onClick={() => {
                  void handleSendPacket();
                }}
                data-testid="sign-onboarding-send-btn"
              >
                {t('sendButton', { count: String(selectedOptions.length) })}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export interface OnboardingPacketProgressStripProps {
  envelopes: readonly SignEnvelopeSummary[];
  slug: string;
  canAskVy?: boolean | undefined;
  onOpenDrawer?: (() => void) | undefined;
}

export function OnboardingPacketProgressStrip({
  envelopes,
  slug,
  canAskVy = true,
  onOpenDrawer,
}: OnboardingPacketProgressStripProps) {
  const t = useTranslations('sign.onboardingPacket');
  const rawLocale = useLocale();
  const locale: 'vi' | 'en' = rawLocale.startsWith('en') ? 'en' : 'vi';

  const packets = useMemo(() => groupOnboardingPackets(envelopes), [envelopes]);
  const [vySummaries, setVySummaries] = useState<Record<string, { answer: string; error: string | null }>>({});
  const [activeVyPacketCode, setActiveVyPacketCode] = useState<string | null>(null);

  const vySummaryMutation = useMutation({
    mutationFn: async (packet: OnboardingPacketGroup) => {
      setActiveVyPacketCode(packet.packetCode);
      const prompt = buildVyOnboardingPacketPrompt(packet, locale);
      const res = await signApi.askVault({ question: prompt, limit: 10 });
      return { packetCode: packet.packetCode, answer: res.summary?.answer?.trim() || '' };
    },
    onSuccess: ({ packetCode: code, answer }) => {
      setVySummaries((prev) => ({
        ...prev,
        [code]: { answer: answer || t('vySummaryEmpty'), error: null },
      }));
      setActiveVyPacketCode((curr) => (curr === code ? null : curr));
    },
    onError: (_err, packet) => {
      setVySummaries((prev) => ({
        ...prev,
        [packet.packetCode]: { answer: '', error: t('vyErrorFallback', { name: COWORKER_ROSTER.gm }) },
      }));
      setActiveVyPacketCode((curr) => (curr === packet.packetCode ? null : curr));
    },
  });

  if (packets.length === 0) {
    return null;
  }

  const handleCopyReminder = async (packet: OnboardingPacketGroup) => {
    const copied = await copyTextToClipboard(buildOnboardingReminderCopy(packet, locale));
    toast(
      copied
        ? t('reminderCopiedToast', { name: packet.hireName })
        : t('reminderCopyFailedToast'),
      copied ? 'success' : 'error',
    );
  };

  return (
    <section
      aria-label={t('progressSectionTitle')}
      className="space-y-3"
      data-testid="sign-onboarding-packets-strip"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{t('progressSectionTitle')}</h2>
          <p className="text-xs text-muted-foreground">{t('progressSectionSubtitle')}</p>
        </div>
        {onOpenDrawer ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            onClick={onOpenDrawer}
            data-testid="sign-onboarding-strip-new-btn"
          >
            {t('progressNewPacketButton')}
          </Button>
        ) : null}
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {packets.slice(0, 6).map((packet) => {
          const vyState = vySummaries[packet.packetCode];
          const isVyRunning = vySummaryMutation.isPending && activeVyPacketCode === packet.packetCode;
          return (
            <Card key={packet.packetCode} data-testid={`sign-onboarding-packet-card-${packet.packetCode}`}>
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <CardTitle className="truncate text-base">{packet.hireName}</CardTitle>
                    <CardDescription className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="font-mono">{packet.packetCode}</span>
                      {packet.hireEmail ? <span className="truncate">{packet.hireEmail}</span> : null}
                    </CardDescription>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={packet.pendingDocs === 0 && packet.blockedDocs === 0 ? 'success' : 'secondary'}>
                      {packet.pendingDocs === 0 && packet.blockedDocs === 0
                        ? t('progressAllSigned')
                        : t('progressSignedCount', {
                            signed: String(packet.completedDocs),
                            total: String(packet.totalDocs),
                          })}
                    </Badge>
                    {packet.pendingDocs > 0 ? (
                      <Badge variant="warning">
                        {t('progressPendingCount', { pending: String(packet.pendingDocs) })}
                      </Badge>
                    ) : null}
                    {packet.blockedDocs > 0 ? (
                      <Badge variant="destructive">
                        {t('progressBlockedCount', { blocked: String(packet.blockedDocs) })}
                      </Badge>
                    ) : null}
                  </div>
                </div>
                <div
                  role="progressbar"
                  aria-label={packet.hireName}
                  aria-valuenow={packet.completionPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className="h-full rounded-full bg-primary transition-all"
                    style={{ width: `${packet.completionPct}%` }}
                  />
                </div>
              </CardHeader>

              <CardContent className="space-y-3">
                <ul className="space-y-1.5">
                  {packet.docs.map((doc) => {
                    const statusVariant =
                      doc.status === 'completed'
                        ? 'success'
                        : doc.status === 'draft'
                          ? 'secondary'
                          : doc.status === 'declined' || doc.status === 'expired' || doc.status === 'voided'
                            ? 'destructive'
                            : 'warning';
                    const statusLabel =
                      doc.status === 'completed'
                        ? t('statusCompleted')
                        : doc.status === 'draft'
                          ? t('statusDraft')
                          : doc.status === 'declined' || doc.status === 'expired' || doc.status === 'voided'
                            ? t('statusAttention')
                            : t('statusPending');
                    return (
                      <li
                        key={doc.envelopeId}
                        className="flex min-h-11 items-center justify-between gap-2 rounded-md border border-border px-2.5 py-2 text-xs"
                      >
                        <Link
                          to="/$slug/sign/envelopes/$id"
                          params={{ slug, id: doc.envelopeId }}
                          className="flex min-h-11 min-w-0 flex-1 items-center font-medium text-foreground hover:underline"
                        >
                          <span className="truncate">{doc.docTitle}</span>
                        </Link>
                        <Badge variant={statusVariant} className="shrink-0 text-xs">
                          {statusLabel}
                        </Badge>
                      </li>
                    );
                  })}
                </ul>

                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11"
                    onClick={() => {
                      void handleCopyReminder(packet);
                    }}
                    data-testid={`sign-onboarding-copy-reminder-${packet.packetCode}`}
                  >
                    {t('copyReminderButton')}
                  </Button>
                  {canAskVy ? (
                    <AiActionButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      aiModule="sign"
                      className="min-h-11"
                      disabled={vySummaryMutation.isPending}
                      onClick={() => vySummaryMutation.mutate(packet)}
                      data-testid={`sign-onboarding-vy-summary-btn-${packet.packetCode}`}
                    >
                      {isVyRunning ? t('vySummarizingButton') : t('vySummarizeButton', { name: COWORKER_ROSTER.gm })}
                    </AiActionButton>
                  ) : null}
                </div>

                {vyState ? (
                  <div
                    className="rounded-md border border-border bg-muted/30 p-2.5 text-xs"
                    data-testid={`sign-onboarding-vy-summary-${packet.packetCode}`}
                  >
                    <p className="font-medium text-foreground">{t('vySummaryTitle', { name: COWORKER_ROSTER.gm })}</p>
                    {vyState.error ? (
                      <p className="mt-1 text-destructive">{vyState.error}</p>
                    ) : (
                      <>
                        <p className="mt-1 whitespace-pre-line text-foreground [overflow-wrap:anywhere]">{vyState.answer}</p>
                        <p className="mt-1.5 text-muted-foreground">
                          {t('vySummaryDisclaimer', { name: COWORKER_ROSTER.gm })}
                        </p>
                      </>
                    )}
                  </div>
                ) : null}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </section>
  );
}
