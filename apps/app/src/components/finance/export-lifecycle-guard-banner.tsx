// SPDX-License-Identifier: AGPL-3.0-only
// Actionable banner shown when an accounting software export is blocked with 409 EINVOICE_LIFECYCLE_EXPORT_BLOCKED
// (Wave 33-3, Refs #13540). Lists blocked invoice series/numbers, lifecycle status badges, formatted amounts,
// and clear remediation links without ever leaking personal data or raw upstream errors.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import type {
  EInvoiceLifecycleBlockedItem,
  EInvoiceLifecycleCheckExportResult,
  EInvoicePullPreviewDirection,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { orpc } from '../../lib/api.ts';
import { ApiError } from '../../lib/errors.ts';
import { formatMoney } from '../../lib/format.ts';
import { EinvoiceLifecycleBadge } from './einvoice-lifecycle-badge.tsx';

export const EINVOICE_LIFECYCLE_BLOCKED_CODE = 'EINVOICE_LIFECYCLE_EXPORT_BLOCKED';

export function isEinvoiceLifecycleExportBlockedError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof ApiError) {
    return error.code === EINVOICE_LIFECYCLE_BLOCKED_CODE || (error.status === 409 && error.code === EINVOICE_LIFECYCLE_BLOCKED_CODE);
  }
  const candidate = error as { code?: unknown } | null;
  return candidate?.code === EINVOICE_LIFECYCLE_BLOCKED_CODE;
}

function formatInvoiceRef(item: EInvoiceLifecycleBlockedItem): string {
  const parts = [item.invoiceSeries?.trim(), item.invoiceNumber?.trim()].filter(
    (part): part is string => Boolean(part && part.length > 0),
  );
  if (parts.length > 0) return parts.join(' · ');
  return item.voucherNo?.trim() || item.documentId;
}

const ACTION_LINK_CLASS =
  'inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-link whitespace-normal break-words transition-colors motion-reduce:transition-none hover:bg-muted/60 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function isPositiveDecimalString(value: string | null): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.startsWith('-')) return false;
  return !/^0(?:\.0+)?$/.test(trimmed);
}

export interface ExportLifecycleGuardBannerViewProps {
  slug: string;
  checkResult?: EInvoiceLifecycleCheckExportResult | null | undefined;
  checking?: boolean | undefined;
  showJournalLink?: boolean | undefined;
  className?: string | undefined;
}

export function ExportLifecycleGuardBannerView({
  slug,
  checkResult,
  checking = false,
  showJournalLink = true,
  className,
}: ExportLifecycleGuardBannerViewProps) {
  const t = useTranslations('exportLifecycleGuard');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const findingsCount = checkResult?.findingsCount ?? 0;
  const blockedItems = checkResult?.blockedItems ?? [];
  const blockedTotal = checkResult?.blockedTotalAmount ?? null;
  const hasPositiveTotal = isPositiveDecimalString(blockedTotal);

  return (
    <Alert
      variant="destructive"
      className={className}
      data-testid="export-lifecycle-guard-banner"
    >
      <ProjectIcon name="alertTriangle" className="size-4 shrink-0" />
      <AlertTitle className="text-sm font-semibold">{t('title')}</AlertTitle>
      <AlertDescription className="mt-1 space-y-3 text-foreground">
        <p className="text-sm leading-relaxed">
          {findingsCount > 0
            ? t('descriptionCount', { count: String(findingsCount) })
            : t('descriptionGeneric')}
        </p>

        {hasPositiveTotal && (
          <p
            className="text-sm font-medium tabular-nums text-destructive"
            data-testid="export-lifecycle-guard-total"
          >
            {t('totalBlockedLabel', { amount: formatMoney(blockedTotal, locale, 'VND') })}
          </p>
        )}

        {checking && blockedItems.length === 0 && (
          <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
            {t('checkingDetails')}
          </p>
        )}

        {blockedItems.length > 0 && (
          <ul
            role="list"
            aria-label={t('listLabel')}
            className="space-y-2 rounded-lg border border-destructive/25 bg-destructive/5 p-3"
            data-testid="export-lifecycle-guard-list"
          >
            {blockedItems.map((item) => (
              <li
                key={item.documentId}
                className="flex flex-wrap items-center justify-between gap-2 text-xs"
                data-testid="export-lifecycle-guard-item"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-mono font-medium tabular-nums text-foreground">
                    {formatInvoiceRef(item)}
                  </span>
                  <EinvoiceLifecycleBadge status={item.lifecycleStatus} />
                  {item.voucherNo && (
                    <span className="text-muted-foreground">
                      {t('voucherLabel', { voucherNo: item.voucherNo })}
                    </span>
                  )}
                </div>
                {item.amount && (
                  <span className="font-medium tabular-nums text-foreground">
                    {formatMoney(item.amount, locale, 'VND')}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}

        {checkResult?.truncated && blockedItems.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {t('truncatedNote', {
              shown: String(blockedItems.length),
              total: String(findingsCount),
            })}
          </p>
        )}

        <p className="text-xs leading-relaxed text-muted-foreground">{t('remediation')}</p>

        <div className="flex flex-wrap gap-2 pt-0.5">
          <Link
            to="/$slug/portal-invoices"
            params={{ slug }}
            className={ACTION_LINK_CLASS}
            data-testid="export-lifecycle-guard-portal-link"
          >
            <span>{t('openPortal')}</span>
          </Link>
          {showJournalLink && (
            <Link
              to="/$slug/journal"
              params={{ slug }}
              className={ACTION_LINK_CLASS}
              data-testid="export-lifecycle-guard-journal-link"
            >
              <span>{t('openJournal')}</span>
            </Link>
          )}
        </div>
      </AlertDescription>
    </Alert>
  );
}

export interface ExportLifecycleGuardBannerProps {
  slug: string;
  error: unknown;
  direction?: EInvoicePullPreviewDirection | undefined;
  legalEntityId?: string | undefined;
  documentIds?: readonly string[] | undefined;
  from?: string | undefined;
  to?: string | undefined;
  useRange?: boolean | undefined;
  showJournalLink?: boolean | undefined;
  className?: string | undefined;
}

export function ExportLifecycleGuardBanner({
  slug,
  error,
  direction = 'purchase',
  legalEntityId,
  documentIds,
  from,
  to,
  useRange = false,
  showJournalLink = true,
  className,
}: ExportLifecycleGuardBannerProps) {
  const isBlocked = isEinvoiceLifecycleExportBlockedError(error);
  const uniqueDocIds = isBlocked && documentIds ? [...new Set(documentIds.filter(Boolean))] : [];
  const hasDocIds = uniqueDocIds.length > 0;
  const shouldCheck = isBlocked && (hasDocIds || useRange || Boolean(from) || Boolean(to));

  const checkQuery = useQuery({
    ...orpc.financeEinvoiceLifecycle.checkExport.queryOptions({
      input: {
        direction,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(hasDocIds ? { documentIds: uniqueDocIds } : {}),
        ...(!hasDocIds && from ? { from } : {}),
        ...(!hasDocIds && to ? { to } : {}),
        ...(!hasDocIds && (useRange || from || to) ? { useRange: true } : {}),
      },
    }),
    enabled: shouldCheck,
    retry: false,
    staleTime: 30_000,
  });

  if (!isBlocked) return null;

  return (
    <ExportLifecycleGuardBannerView
      slug={slug}
      checkResult={checkQuery.data?.blocked ? checkQuery.data : null}
      checking={checkQuery.isPending && shouldCheck}
      showJournalLink={showJournalLink}
      className={className}
    />
  );
}
