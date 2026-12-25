// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese SME Starter Template Gallery (Slice 12b, #6668; Slice 38, #7883):
// 9 ready-to-use SME starter templates (4 featured staples + 5 additional) with 1-click installStarter
// (pre-placed Party A / Party B roles & 6 fields) and "Customize with Vy" handoff into ContractDrafterDialog.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { ErrorText } from '../ui.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { SIGN_DYNAMIC_REFLOW_STARTER_KINDS } from '@ludy/kernel-contract';
import {
  signApi,
  type SignStarterCatalogItem,
  type SignStarterTemplateKind,
  type SignTemplateInstallStarterResult,
} from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';

const FALLBACK_SIGN_STARTER_CATALOG: readonly SignStarterCatalogItem[] = [
  {
    kind: 'service_agreement',
    category: 'commercial',
    labelVi: 'Hợp đồng dịch vụ',
    labelEn: 'Service Agreement',
    descriptionVi: 'Mẫu chuẩn cung cấp dịch vụ B2B cho SME: phạm vi công việc, nghiệm thu, thanh toán và 6 ô ký sẵn.',
    descriptionEn: 'Standard B2B service contract for SMEs with scope, acceptance, payment terms, and 6 pre-placed fields.',
    estimatedMinutes: 2,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 1,
  },
  {
    kind: 'office_house_lease',
    category: 'lease',
    labelVi: 'Hợp đồng thuê văn phòng / nhà ở',
    labelEn: 'Office & House Lease Agreement',
    descriptionVi: 'Mẫu thuê mặt bằng, văn phòng hoặc nhà ở: tiền cọc, kỳ thanh toán, bàn giao hiện trạng và 6 ô ký sẵn.',
    descriptionEn: 'Office or residential lease with deposit, payment schedule, handover terms, and 6 pre-placed fields.',
    estimatedMinutes: 3,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 2,
  },
  {
    kind: 'nda_mutual',
    category: 'confidentiality',
    labelVi: 'NDA 2 chiều',
    labelEn: 'Mutual NDA',
    descriptionVi: 'Thỏa thuận bảo mật thông tin hai chiều cho đối tác, khách hàng hoặc nhà cung cấp với 6 ô ký sẵn.',
    descriptionEn: 'Mutual confidentiality agreement for partners, clients, or vendors with 6 pre-placed fields.',
    estimatedMinutes: 2,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 3,
  },
  {
    kind: 'acceptance_minutes',
    category: 'handover',
    labelVi: 'Biên bản nghiệm thu',
    labelEn: 'Acceptance Minutes',
    descriptionVi: 'Xác nhận bàn giao và nghiệm thu hạng mục công việc hoặc đơn hàng làm căn cứ thanh toán.',
    descriptionEn: 'Formal deliverable handover and acceptance minutes supporting invoice settlement.',
    estimatedMinutes: 2,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 4,
  },
  {
    kind: 'liquidation_minutes',
    category: 'handover',
    labelVi: 'Biên bản thanh lý',
    labelEn: 'Liquidation Minutes',
    descriptionVi: 'Chốt hoàn thành nghĩa vụ, đối chiếu công nợ còn lại và kết thúc hợp đồng rõ ràng.',
    descriptionEn: 'Confirm obligation completion, final settlement balance, and clean contract closure.',
    estimatedMinutes: 2,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 5,
  },
  {
    kind: 'freelancer_contract',
    category: 'freelance',
    labelVi: 'Hợp đồng cộng tác viên',
    labelEn: 'Freelancer Contract',
    descriptionVi: 'Hợp đồng dịch vụ cá nhân / cộng tác viên ngắn hạn kèm điều khoản bàn giao sản phẩm và quyền sở hữu.',
    descriptionEn: 'Independent contractor agreement covering deliverables, IP assignment, and payment milestones.',
    estimatedMinutes: 2,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 6,
  },
  {
    kind: 'goods_purchase',
    category: 'commercial',
    labelVi: 'Hợp đồng mua bán hàng hóa',
    labelEn: 'Goods Purchase Agreement',
    descriptionVi: 'Hợp đồng mua bán hàng hóa chuẩn Luật Thương mại 2005: danh mục hàng, giao nhận, giá trị, thuế GTGT/hóa đơn điện tử và bảo hành.',
    descriptionEn: 'Goods purchase contract under Vietnam Commercial Law 2005 covering goods list, delivery, price + VAT/e-invoice, warranty, and payment.',
    estimatedMinutes: 3,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 7,
  },
  {
    kind: 'business_cooperation',
    category: 'commercial',
    labelVi: 'Hợp đồng hợp tác kinh doanh / đại lý',
    labelEn: 'Business Cooperation & Agency Agreement',
    descriptionVi: 'Hợp đồng hợp tác kinh doanh hoặc đại lý theo Bộ luật Dân sự 2015 và Luật Thương mại 2005: phạm vi, chia doanh thu/hoa hồng, đối soát và chấm dứt.',
    descriptionEn: 'Business cooperation or agency contract under Civil Code 2015 & Commercial Law 2005 covering scope, revenue/commission split, settlement cycle, and termination.',
    estimatedMinutes: 4,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 8,
  },
  {
    kind: 'combined_acceptance_liquidation',
    category: 'handover',
    labelVi: 'Biên bản nghiệm thu & thanh lý gộp',
    labelEn: 'Combined Acceptance & Liquidation Minutes',
    descriptionVi: 'Biên bản 1 trang gộp nghiệm thu bàn giao và thanh lý quyết toán: số hợp đồng gốc, ngày nghiệm thu, số tiền quyết toán và hóa đơn GTGT.',
    descriptionEn: 'One-page combined handover and final settlement minutes with contract ref, acceptance date, final payable amount, and VAT invoice confirmation.',
    estimatedMinutes: 2,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 9,
  },
  {
    kind: 'internal_advance_request',
    category: 'internal_team',
    labelVi: 'Đề nghị tạm ứng / thanh toán nội bộ',
    labelEn: 'Internal Advance / Expense Approval',
    descriptionVi: 'Phiếu đề nghị tạm ứng công tác phí hoặc thanh toán chi phí nội bộ cho nhân viên kèm hạn hoàn ứng và chữ ký duyệt.',
    descriptionEn: 'Internal employee advance or expense reimbursement request with purpose, amount, settlement deadline, and approval fields.',
    estimatedMinutes: 2,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 10,
  },
  {
    kind: 'employee_asset_handover',
    category: 'internal_team',
    labelVi: 'Biên bản bàn giao tài sản & thiết bị nhân viên',
    labelEn: 'Employee Asset Handover Minute',
    descriptionVi: 'Biên bản bàn giao máy tính, điện thoại, thẻ ra vào và thiết bị làm việc cho nhân viên kèm trách nhiệm bảo quản, hoàn trả.',
    descriptionEn: 'Documents company laptop, phone, badge, or equipment issued to an employee with condition and return terms.',
    estimatedMinutes: 2,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 11,
  },
  {
    kind: 'internal_employee_nda',
    category: 'internal_team',
    labelVi: 'Cam kết bảo mật thông tin nhân sự',
    labelEn: 'Internal Employee NDA',
    descriptionVi: 'Cam kết bảo mật dữ liệu khách hàng, bảng giá, mã nguồn và tài liệu nội bộ dành cho nhân viên theo Bộ luật Lao động 2019.',
    descriptionEn: 'Internal employee NDA protecting customer lists, pricing, source code, and internal trade secrets.',
    estimatedMinutes: 2,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 12,
  },
  {
    kind: 'company_handbook_ack',
    category: 'internal_team',
    labelVi: 'Xác nhận đã đọc & tuân thủ Nội quy công ty',
    labelEn: 'Company Handbook / Policy Acknowledgement',
    descriptionVi: 'Biên bản xác nhận nhân viên đã tiếp nhận, đọc hiểu và cam kết tuân thủ Nội quy công ty và chính sách bảo mật.',
    descriptionEn: 'Confirms the employee received, read, and agrees to comply with the company handbook and internal policies.',
    estimatedMinutes: 1,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 13,
  },
  {
    kind: 'internal_signing_auth',
    category: 'internal_team',
    labelVi: 'Giấy ủy quyền ký duyệt nội bộ có thời hạn',
    labelEn: 'Time-Bounded Internal Signing Authorization',
    descriptionVi: 'Ủy quyền nội bộ có thời hạn và hạn mức rõ ràng để quản lý hoặc kế toán thay mặt ký duyệt chứng từ khi Giám đốc đi công tác.',
    descriptionEn: 'Time-bounded internal signing authorization with clear scope and approval cap for managers or accountants.',
    estimatedMinutes: 2,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 14,
  },
] as const;

interface SignStarterGalleryProps {
  /** Limit how many starter cards to display (e.g. 4 on /sign/envelopes quick-start). Defaults to all 9. */
  limit?: number | undefined;
  /** Compact styling for quick-start strip above existing lists. */
  compact?: boolean | undefined;
  /** Render a collapsible header toggle (useful when templates already exist). */
  collapsible?: boolean | undefined;
  /** Initial expanded state when `collapsible` is true. */
  defaultExpanded?: boolean | undefined;
  /** Optional custom heading override. */
  heading?: string | undefined;
  /** Called immediately after `installStarter` succeeds so the caller can open/select the template or envelope. */
  onInstalled?: ((result: SignTemplateInstallStarterResult, kind: SignStarterTemplateKind) => void | Promise<void>) | undefined;
  /** Called when the user clicks "Customize with Vy" to open ContractDrafterDialog pre-selected to `kind`. */
  onCustomizeWithVy?: ((kind: SignStarterTemplateKind) => void) | undefined;
  /** Optional `createDraftEnvelope` flag forwarded to `installStarter`. */
  createDraftEnvelope?: boolean | undefined;
  /** Optional test ID override for the root container. */
  testId?: string | undefined;
}

export function SignStarterGallery({
  limit,
  compact = false,
  collapsible = false,
  defaultExpanded = true,
  heading,
  onInstalled,
  onCustomizeWithVy,
  createDraftEnvelope = false,
  testId = 'sign-starter-gallery',
}: SignStarterGalleryProps) {
  const t = useTranslations('sign.starterGallery');
  const locale = useLocale();
  const isVi = locale.toLowerCase().startsWith('vi');
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [installingKind, setInstallingKind] = useState<SignStarterTemplateKind | null>(null);
  const [installingMode, setInstallingMode] = useState<'standard' | 'webform'>('standard');
  const [installError, setInstallError] = useState<string | null>(null);

  const catalogQuery = useQuery({
    queryKey: ['sign', 'templates', 'starterCatalog'],
    queryFn: () => signApi.starterCatalog(),
    staleTime: 5 * 60_000,
  });

  const sortedItems = (catalogQuery.data && catalogQuery.data.length > 0 ? catalogQuery.data : FALLBACK_SIGN_STARTER_CATALOG)
    .toSorted((a, b) => a.featuredOrder - b.featuredOrder);
  const items = typeof limit === 'number' && limit > 0 ? sortedItems.slice(0, limit) : sortedItems;

  const installMutation = useMutation({
    mutationFn: async (vars: { kind: SignStarterTemplateKind; webFormReflow?: boolean }) => {
      setInstallError(null);
      setInstallingKind(vars.kind);
      setInstallingMode(vars.webFormReflow ? 'webform' : 'standard');
      return signApi.installStarter({
        kind: vars.kind,
        ...(vars.webFormReflow
          ? { enableDynamicReflow: true, enableDirectLink: true }
          : createDraftEnvelope
            ? { createDraftEnvelope: true }
            : {}),
      });
    },
    onSuccess: async (result, vars) => {
      await queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] });
      if (result.envelopeId) {
        await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      }
      toast(
        vars.webFormReflow
          ? t('webFormInstalledToast')
          : t('installedToast', { roles: String(result.rolesCount), fields: String(result.fieldsCount) }),
      );
      await onInstalled?.(result, vars.kind);
    },
    onError: (err) => {
      setInstallError(errorMessage(err));
    },
    onSettled: () => {
      setInstallingKind(null);
    },
  });

  const handleInstall = (kind: SignStarterTemplateKind, webFormReflow = false) => {
    if (installMutation.isPending) return;
    installMutation.mutate({ kind, webFormReflow });
  };

  return (
    <section
      className={cn(
        'w-full min-w-0 rounded-xl border border-border bg-card',
        compact ? 'p-3' : 'p-3.5 sm:p-4',
      )}
      data-testid={testId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-semibold text-foreground">
            {heading ?? t('title')}
          </h2>
          <Badge variant="secondary">{t('countBadge', { count: String(items.length) })}</Badge>
        </div>

        {collapsible ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 shrink-0 md:min-h-0"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            data-testid={`${testId}-toggle`}
          >
            {expanded ? t('collapseButton') : t('expandButton')}
          </Button>
        ) : null}
      </div>

      {installError ? (
        <div className="mt-2.5" data-testid={`${testId}-error`}>
          <ErrorText>{installError}</ErrorText>
        </div>
      ) : null}

      {!collapsible || expanded ? (
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
          {items.map((item) => {
            const label = isVi ? item.labelVi : item.labelEn;
            const description = isVi ? item.descriptionVi : item.descriptionEn;
            const isInstallingThis = installMutation.isPending && installingKind === item.kind;
            const supportsWebFormReflow = (SIGN_DYNAMIC_REFLOW_STARTER_KINDS as readonly string[]).includes(item.kind);
            return (
              <Card
                key={item.kind}
                className="flex min-w-0 flex-col justify-between border-border bg-background"
                data-testid={`starter-card-${item.kind}`}
              >
                <CardHeader className="space-y-1 p-3 pb-2">
                  <div className="flex items-start justify-between gap-2">
                    <CardTitle className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
                      {label}
                    </CardTitle>
                    <Badge variant="outline" className="shrink-0 text-xs">
                      {t('estimatedMinutesBadge', { minutes: String(item.estimatedMinutes) })}
                    </Badge>
                  </div>
                  <CardDescription className="line-clamp-1 text-xs text-muted-foreground">
                    {description}
                  </CardDescription>
                </CardHeader>

                <CardContent className="flex flex-wrap items-center gap-2 p-3 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    className="max-md:min-h-11"
                    loading={isInstallingThis && installingMode === 'standard'}
                    disabled={installMutation.isPending}
                    onClick={() => handleInstall(item.kind, false)}
                    data-testid={`starter-install-${item.kind}`}
                  >
                    {t('installButton')}
                  </Button>
                  {supportsWebFormReflow && !createDraftEnvelope ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="max-md:min-h-11"
                      loading={isInstallingThis && installingMode === 'webform'}
                      disabled={installMutation.isPending}
                      onClick={() => handleInstall(item.kind, true)}
                      data-testid={`starter-webform-${item.kind}`}
                    >
                      {t('webFormReflowButton')}
                    </Button>
                  ) : null}
                  {onCustomizeWithVy ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-11"
                      disabled={installMutation.isPending}
                      onClick={() => onCustomizeWithVy(item.kind)}
                      data-testid={`starter-customize-${item.kind}`}
                    >
                      {t('customizeWithVyButton')}
                    </Button>
                  ) : null}
                </CardContent>
              </Card>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
