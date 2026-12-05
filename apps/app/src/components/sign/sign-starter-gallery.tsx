// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese SME Starter Template Gallery (Slice 12b, #6668):
// 6 ready-to-use SME starter templates (4 featured staples + 2 additional) with 1-click installStarter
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
] as const;

interface SignStarterGalleryProps {
  /** Limit how many starter cards to display (e.g. 4 on /sign/envelopes quick-start). Defaults to all 6. */
  limit?: number | undefined;
  /** Compact styling for quick-start strip above existing lists. */
  compact?: boolean | undefined;
  /** Render a collapsible header toggle (useful when templates already exist). */
  collapsible?: boolean | undefined;
  /** Initial expanded state when `collapsible` is true. */
  defaultExpanded?: boolean | undefined;
  /** Optional custom heading override. */
  heading?: string | undefined;
  /** Optional custom subtitle override. */
  subtitle?: string | undefined;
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
  subtitle,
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
  const [installError, setInstallError] = useState<string | null>(null);

  const catalogQuery = useQuery({
    queryKey: ['sign', 'templates', 'starterCatalog'],
    queryFn: () => signApi.starterCatalog(),
    staleTime: 5 * 60_000,
  });

  const sortedItems = [...(catalogQuery.data && catalogQuery.data.length > 0 ? catalogQuery.data : FALLBACK_SIGN_STARTER_CATALOG)]
    .sort((a, b) => a.featuredOrder - b.featuredOrder);
  const items = typeof limit === 'number' && limit > 0 ? sortedItems.slice(0, limit) : sortedItems;

  const installMutation = useMutation({
    mutationFn: async (kind: SignStarterTemplateKind) => {
      setInstallError(null);
      setInstallingKind(kind);
      return signApi.installStarter({
        kind,
        ...(createDraftEnvelope ? { createDraftEnvelope: true } : {}),
      });
    },
    onSuccess: async (result, kind) => {
      await queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] });
      if (result.envelopeId) {
        await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      }
      toast(t('installedToast', { roles: String(result.rolesCount), fields: String(result.fieldsCount) }));
      await onInstalled?.(result, kind);
    },
    onError: (err) => {
      setInstallError(errorMessage(err));
    },
    onSettled: () => {
      setInstallingKind(null);
    },
  });

  const handleInstall = (kind: SignStarterTemplateKind) => {
    if (installMutation.isPending) return;
    installMutation.mutate(kind);
  };

  return (
    <section
      className={cn(
        'w-full min-w-0 rounded-xl border border-border bg-card',
        compact ? 'p-3 sm:p-4' : 'p-4 sm:p-5',
      )}
      data-testid={testId}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground sm:text-base">
              {heading ?? t('title')}
            </h2>
            <Badge variant="secondary">{t('countBadge', { count: String(items.length) })}</Badge>
          </div>
          <p className="text-xs text-muted-foreground sm:text-sm">
            {subtitle ?? t('subtitle')}
          </p>
        </div>

        {collapsible ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 shrink-0"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            data-testid={`${testId}-toggle`}
          >
            {expanded ? t('collapseButton') : t('expandButton')}
          </Button>
        ) : null}
      </div>

      {installError ? (
        <div className="mt-3" data-testid={`${testId}-error`}>
          <ErrorText>{installError}</ErrorText>
        </div>
      ) : null}

      {!collapsible || expanded ? (
        <div
          className={cn(
            'mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2',
            limit === 4 ? 'lg:grid-cols-2' : 'lg:grid-cols-3',
          )}
        >
          {items.map((item) => {
            const label = isVi ? item.labelVi : item.labelEn;
            const description = isVi ? item.descriptionVi : item.descriptionEn;
            const isInstallingThis = installMutation.isPending && installingKind === item.kind;
            return (
              <Card
                key={item.kind}
                className="flex min-w-0 flex-col justify-between border-border bg-background"
                data-testid={`starter-card-${item.kind}`}
              >
                <CardHeader className={cn('space-y-1.5', compact ? 'p-3 pb-2' : 'p-4 pb-2')}>
                  <div className="flex flex-wrap items-start justify-between gap-1.5">
                    <CardTitle className="min-w-0 flex-1 break-words text-sm font-semibold text-foreground">
                      {label}
                    </CardTitle>
                    <Badge variant="outline" className="shrink-0">
                      {t('estimatedMinutesBadge', { minutes: String(item.estimatedMinutes) })}
                    </Badge>
                  </div>
                  <CardDescription className="break-words text-xs leading-relaxed text-muted-foreground">
                    {description}
                  </CardDescription>
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <Badge variant="secondary" data-testid={`starter-meta-${item.kind}`}>
                      {t('roleFieldBadge', {
                        roles: String(item.defaultRolesCount),
                        fields: String(item.defaultFieldsCount),
                      })}
                    </Badge>
                  </div>
                </CardHeader>

                <CardContent className={cn('flex flex-col gap-2 pt-2', compact ? 'p-3 pt-2' : 'p-4 pt-2')}>
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11 w-full justify-center whitespace-normal text-center"
                    loading={isInstallingThis}
                    disabled={installMutation.isPending}
                    onClick={() => handleInstall(item.kind)}
                    data-testid={`starter-install-${item.kind}`}
                  >
                    {t('installButton')}
                  </Button>
                  {onCustomizeWithVy ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 w-full justify-center whitespace-normal text-center"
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
