// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Template Quick-Preview & Vietnam SME Variable Checklist modal (Wave 48C, Slice 161, #12781).
// Displays signer role flow (sequential vs parallel), field counts by type, and detected Vietnam SME
// placeholders/fields with a direct "Use this template" CTA. 100% deterministic / AI-off.
import { useEffect, useMemo, useRef, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { cn } from '@ludy/ui/lib/utils';
import type { SignTemplateDetail, SignTemplateSummary } from '../../lib/sign-api.ts';
import {
  buildTemplateQuickPreview,
  type QuickPreviewChecklistItem,
  type QuickPreviewFieldCategory,
  type VnSmeChecklistCategory,
} from '../../features/sign/template-quick-preview.ts';

export interface TemplateQuickPreviewModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly triggerRef?: RefObject<HTMLElement | null> | undefined;
  readonly template: SignTemplateSummary | null;
  readonly detail?: SignTemplateDetail | null | undefined;
  readonly canWrite?: boolean | undefined;
  readonly loadingDetail?: boolean | undefined;
  readonly detailError?: string | null | undefined;
  readonly onRetryDetail?: (() => void) | undefined;
  readonly onUseTemplate: (templateId: string) => void;
}

const STATUS_BADGE_VARIANT = {
  draft: 'secondary',
  active: 'success',
  archived: 'outline',
} as const;

const CHECKLIST_BADGE_VARIANT: Readonly<Record<VnSmeChecklistCategory, 'default' | 'secondary' | 'outline'>> = {
  vn_mst: 'default',
  vn_cccd: 'default',
  vn_address: 'default',
  contract_value: 'default',
  vn_phone: 'secondary',
  email: 'secondary',
  date: 'secondary',
  party_info: 'outline',
  custom: 'outline',
};

function ChecklistRow({
  item,
  isEn,
  categoryLabel,
  requiredLabel,
}: {
  readonly item: QuickPreviewChecklistItem;
  readonly isEn: boolean;
  readonly categoryLabel: string;
  readonly requiredLabel: string;
}) {
  const label = isEn ? item.labelEn : item.labelVi;
  const hint = isEn ? item.hintEn : item.hintVi;

  return (
    <li
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between"
      data-testid={`sign-tpl-preview-var-${item.category}`}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={CHECKLIST_BADGE_VARIANT[item.category]} className="shrink-0">
            {categoryLabel}
          </Badge>
          <span className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">
            {label}
          </span>
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {item.rawKey}
          </code>
        </div>
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{hint}</p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <Badge variant={item.required ? 'secondary' : 'outline'}>
          {requiredLabel}
        </Badge>
      </div>
    </li>
  );
}

export function TemplateQuickPreviewModal({
  open,
  onOpenChange,
  triggerRef,
  template,
  detail,
  canWrite = true,
  loadingDetail = false,
  detailError = null,
  onRetryDetail,
  onUseTemplate,
}: TemplateQuickPreviewModalProps) {
  const t = useTranslations('sign.templates.quickPreview');
  const tTemplates = useTranslations('sign.templates');
  const tSign = useTranslations('sign');
  const common = useTranslations('common');
  const locale = useLocale();
  const isEn = locale.startsWith('en');

  const skipTriggerRestoreRef = useRef(false);

  useEffect(() => {
    if (open) {
      skipTriggerRestoreRef.current = false;
    }
  }, [open]);

  const preview = useMemo(
    () => (template ? buildTemplateQuickPreview({ summary: template, detail }) : null),
    [template, detail],
  );

  const fieldCategoryLabels: Readonly<Record<QuickPreviewFieldCategory, string>> = {
    signature: t('fieldCategory.signature'),
    initials: t('fieldCategory.initials'),
    stamp: t('fieldCategory.stamp'),
    date: t('fieldCategory.date'),
    text: t('fieldCategory.text'),
    other: t('fieldCategory.other'),
  };

  const checklistCategoryLabels: Readonly<Record<VnSmeChecklistCategory, string>> = {
    vn_mst: t('checklistCategory.vn_mst'),
    vn_cccd: t('checklistCategory.vn_cccd'),
    vn_address: t('checklistCategory.vn_address'),
    contract_value: t('checklistCategory.contract_value'),
    vn_phone: t('checklistCategory.vn_phone'),
    email: t('checklistCategory.email'),
    date: t('checklistCategory.date'),
    party_info: t('checklistCategory.party_info'),
    custom: t('checklistCategory.custom'),
  };

  return (
    <Dialog open={open && Boolean(preview)} onOpenChange={onOpenChange}>
      <DialogContent
        className="min-w-0 sm:max-w-2xl"
        closeLabel={common('close')}
        finalFocus={() => (skipTriggerRestoreRef.current ? false : (triggerRef?.current ?? true))}
        data-testid="sign-tpl-quick-preview-modal"
      >
        {preview ? (
          <>
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={STATUS_BADGE_VARIANT[preview.status]}>
              {tTemplates(`status.${preview.status}`)}
            </Badge>
            <Badge variant="outline" data-testid="sign-tpl-preview-routing-badge">
              {preview.routingMode === 'sequential'
                ? tTemplates('routingSequential')
                : tTemplates('routingParallel')}
            </Badge>
            {preview.pageCount !== null ? (
              <Badge variant="secondary">
                {t('pagesBadge', { count: String(preview.pageCount) })}
              </Badge>
            ) : null}
            {preview.documentCount > 1 ? (
              <Badge variant="outline">
                {tTemplates('multiDocBadge', { count: String(preview.documentCount) })}
              </Badge>
            ) : null}
            {preview.approverCount > 0 ? (
              <Badge variant="outline">
                {tTemplates('approvers.countBadge', { count: String(preview.approverCount) })}
              </Badge>
            ) : null}
            {preview.directLinkEnabled ? (
              <Badge variant="outline">{tTemplates('directLinkBadge')}</Badge>
            ) : null}
          </div>
          <DialogTitle className="[overflow-wrap:anywhere]">{preview.title}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {preview.description?.trim() ? preview.description : t('subtitle')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {detailError ? (
            <Alert variant="destructive" data-testid="sign-tpl-preview-error">
              <AlertDescription className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <span className="[overflow-wrap:anywhere]">{detailError}</span>
                {onRetryDetail ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    loading={loadingDetail}
                    className="min-h-11 shrink-0"
                    onClick={onRetryDetail}
                    data-testid="sign-tpl-preview-retry-btn"
                  >
                    {tTemplates('retryButton')}
                  </Button>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}

          {/* Section 1: Signer Role Flow */}
          <section aria-labelledby="sign-tpl-preview-roles-heading" className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3
                id="sign-tpl-preview-roles-heading"
                className="text-sm font-semibold text-foreground"
              >
                {t('rolesHeading', { count: String(preview.totalRoleCount) })}
              </h3>
              <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {preview.routingMode === 'sequential'
                  ? t('routingSequentialHint')
                  : t('routingParallelHint')}
              </span>
            </div>

            {loadingDetail && !preview.hasDetail ? (
              <div
                className="rounded-lg border border-border bg-muted/30 px-3 py-3 text-xs text-muted-foreground"
                data-testid="sign-tpl-preview-loading"
              >
                {t('loadingDetail')}
              </div>
            ) : !preview.hasDetail ? (
              <div
                className="rounded-lg border border-dashed border-border bg-muted/20 px-3 py-3 text-xs text-muted-foreground"
                data-testid="sign-tpl-preview-roles-unavailable"
              >
                {t('detailUnavailable')}
              </div>
            ) : preview.roles.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border bg-muted/20 px-3 py-3 text-xs text-muted-foreground">
                {t('noRolesHint')}
              </div>
            ) : (
              <ol className="space-y-2" data-testid="sign-tpl-preview-roles-list">
                {preview.roles.map((role) => (
                  <li
                    key={role.id}
                    className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                    data-testid={`sign-tpl-preview-role-${role.roleKey}`}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <span
                        className={cn(
                          'inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full px-1.5 text-xs font-medium',
                          role.stepNumber !== null
                            ? 'bg-primary/10 text-primary'
                            : 'bg-muted text-muted-foreground',
                        )}
                      >
                        {role.stepNumber !== null
                          ? preview.routingMode === 'sequential'
                            ? t('stepNumber', { step: String(role.stepNumber) })
                            : t('parallelStepBadge')
                          : t('ccStepBadge')}
                      </span>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                            {role.roleLabel || role.roleKey}
                          </span>
                          <Badge variant="secondary">
                            {tSign(`signer.roles.${role.signerRole}`)}
                          </Badge>
                          {role.isInternalFixed ? (
                            <Badge variant="outline">{t('internalAssigneeBadge')}</Badge>
                          ) : null}
                          {role.requireEmailOtp ? (
                            <Badge variant="outline">{t('otpRequiredBadge')}</Badge>
                          ) : null}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {role.deliveryMode === 'email'
                            ? tTemplates('deliveryEmail')
                            : tTemplates('deliveryLink')}
                        </p>
                      </div>
                    </div>
                    <div className="shrink-0 text-xs text-muted-foreground">
                      {t('roleFieldCount', { count: String(role.fieldCount) })}
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>

          {/* Section 2: Field Counts by Type */}
          <section aria-labelledby="sign-tpl-preview-fields-heading" className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3
                id="sign-tpl-preview-fields-heading"
                className="text-sm font-semibold text-foreground"
              >
                {t('fieldsHeading')}
              </h3>
              <span className="text-xs text-muted-foreground" data-testid="sign-tpl-preview-fields-total">
                {preview.hasDetail
                  ? t('fieldsSummaryDetail', {
                      total: String(preview.fieldSummary.totalFields),
                      required: String(preview.fieldSummary.requiredFields),
                    })
                  : t('fieldsSummaryCount', {
                      total: String(preview.fieldSummary.totalFields),
                    })}
              </span>
            </div>

            <div
              className="grid grid-cols-2 gap-2 sm:grid-cols-3"
              data-testid="sign-tpl-preview-fields-grid"
            >
              {preview.fieldSummary.breakdown.map((entry) => (
                <div
                  key={entry.category}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2"
                  data-testid={`sign-tpl-preview-field-count-${entry.category}`}
                >
                  <span className="min-w-0 text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                    {fieldCategoryLabels[entry.category]}
                  </span>
                  <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                    {!preview.hasDetail ? (loadingDetail ? '...' : '--') : entry.count}
                  </span>
                </div>
              ))}
            </div>
          </section>

          {/* Section 3: Vietnam SME Variable & Field Checklist */}
          <section aria-labelledby="sign-tpl-preview-checklist-heading" className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3
                id="sign-tpl-preview-checklist-heading"
                className="text-sm font-semibold text-foreground"
              >
                {t('checklistHeading', { count: String(preview.variableChecklist.length) })}
              </h3>
              {preview.coreVnSmeDetectedCount > 0 ? (
                <Badge variant="secondary" data-testid="sign-tpl-preview-vn-sme-badge">
                  {t('vnSmeDetectedBadge', { count: String(preview.coreVnSmeDetectedCount) })}
                </Badge>
              ) : null}
            </div>

            {preview.variableChecklist.length === 0 ? (
              <div
                className="rounded-lg border border-dashed border-border bg-muted/20 px-3 py-3 text-xs text-muted-foreground"
                data-testid="sign-tpl-preview-checklist-empty"
              >
                {t('checklistEmpty')}
              </div>
            ) : (
              <ul className="space-y-2" data-testid="sign-tpl-preview-checklist-list">
                {preview.variableChecklist.map((item) => (
                  <ChecklistRow
                    key={item.key}
                    item={item}
                    isEn={isEn}
                    categoryLabel={checklistCategoryLabels[item.category]}
                    requiredLabel={item.required ? t('requiredBadge') : t('optionalBadge')}
                  />
                ))}
              </ul>
            )}
          </section>
        </div>

        <DialogFooter className="pt-2">
          {canWrite && !preview.canUseTemplate ? (
            <p className="mr-auto self-center text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {t('archivedCannotUse')}
            </p>
          ) : null}
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
            data-testid="sign-tpl-quick-preview-close-btn"
          >
            {common('close')}
          </Button>
          {canWrite ? (
            <Button
              type="button"
              className="min-h-11"
              disabled={!preview.canUseTemplate}
              onClick={() => {
                skipTriggerRestoreRef.current = true;
                onUseTemplate(preview.templateId);
              }}
              data-testid="sign-tpl-quick-preview-use-btn"
            >
              {t('useTemplateCta')}
            </Button>
          ) : null}
        </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
