// SPDX-License-Identifier: AGPL-3.0-only
// 1-click unbilled project time -> Finance draft sales invoice handoff dialog (Wave 17B Slice 2, Refs #8347, Refs #8338).
// Follows ADR-0050 browser handoff: optionally marks entries billed with an editable reference, then opens Finance draft form prefilled for human review.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { PROJECT_TIME_INVOICE_REF_MAX } from '@ludy/kernel-contract';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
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
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import { buildSalesInvoiceTimeHandoffSearch } from '../../lib/project-acceptance-pdf.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import { formatDecimalHours, formatDecimalMoney } from '../../lib/projects-time.ts';

export interface ProjectTimeBillingHandoffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug?: string | undefined;
  projectId: string;
  onMarked?: (() => void) | undefined;
}

export function ProjectTimeBillingHandoffDialog({
  open,
  onOpenChange,
  slug,
  projectId,
  onMarked,
}: ProjectTimeBillingHandoffDialogProps) {
  const t = useTranslations('projects.time');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const navigate = useNavigate();
  const idPrefix = useId();
  useModulesVersion();
  const financeInstalled = installedModules().includes('finance');

  const [invoiceRefDraft, setInvoiceRefDraft] = useState<string | null>(null);
  const [markAsBilled, setMarkAsBilled] = useState(true);
  const [refError, setRefError] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());

  const handoffQuery = useQuery({
    ...orpc.projects.timeInvoiceHandoff.queryOptions({
      input: { projectId },
    }),
    enabled: open,
  });

  const markBilled = useMutation(orpc.projects.markTimeBilled.mutationOptions());

  useEffect(() => {
    if (!open) return;
    setInvoiceRefDraft(null);
    setMarkAsBilled(true);
    setRefError(false);
    setIdempotencyKey(crypto.randomUUID());
    markBilled.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId]);

  const handoff = handoffQuery.data;
  const invoiceRef = invoiceRefDraft ?? handoff?.suggestedRef ?? '';

  const canProceed =
    handoff !== undefined &&
    handoff.entryCount > 0 &&
    (financeInstalled || markAsBilled);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!handoff || handoff.entryCount === 0) return;

    const trimmedRef = invoiceRef.trim();
    if (markAsBilled && !trimmedRef) {
      setRefError(true);
      return;
    }
    setRefError(false);

    if (markAsBilled) {
      try {
        await markBilled.mutateAsync({
          projectId,
          entryIds: handoff.entryIds,
          invoiceRef: trimmedRef,
          idempotencyKey,
        });
      } catch {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: orpc.projects.timeSummary.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.retainerRollover.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.budgetHealthBrief.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.board.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.get.key() });
      void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
      onMarked?.();
    }

    onOpenChange(false);

    if (financeInstalled && slug) {
      const search = buildSalesInvoiceTimeHandoffSearch({
        description: handoff.lineDescription,
        reference: trimmedRef || handoff.suggestedRef,
        quantity: handoff.totalHours,
        unit: t('invoiceHandoffUnit'),
        unitPrice: handoff.effectiveUnitPrice,
        partyId: handoff.clientPartyId,
      });
      void navigate({
        to: '/o/$slug/sales-invoices',
        params: { slug },
        search,
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={common('close')} className="sm:max-w-lg" data-testid="project-time-billing-handoff-dialog">
        <DialogHeader>
          <DialogTitle>{t('invoiceHandoffTitle')}</DialogTitle>
          <DialogDescription>{t('invoiceHandoffDesc')}</DialogDescription>
        </DialogHeader>

        {handoffQuery.isPending ? (
          <RowsSkeleton rows={3} />
        ) : handoffQuery.error ? (
          <ErrorText>{errorMessage(handoffQuery.error)}</ErrorText>
        ) : !handoff || handoff.entryCount === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="project-time-handoff-empty">
            {t('invoiceHandoffEmpty')}
          </p>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/30 p-3 text-xs">
              <div>
                <dt className="text-subtle-foreground">{t('invoiceHandoffEntriesLabel')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="handoff-entry-count">
                  {t('invoiceHandoffEntriesValue', { count: String(handoff.entryCount) })}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('invoiceHandoffHoursLabel')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="handoff-total-hours">
                  {formatDecimalHours(handoff.totalHours, locale)} {t('invoiceHandoffUnit')}
                </dd>
              </div>
              <div className="col-span-2 border-t border-border/60 pt-2">
                <dt className="text-subtle-foreground">{t('invoiceHandoffTotalLabel')}</dt>
                <dd className="mt-0.5 text-base font-semibold text-primary tabular-nums" data-testid="handoff-total-amount">
                  {formatDecimalMoney(handoff.totalAmount, locale)} {handoff.budgetCurrency}
                </dd>
              </div>
            </dl>

            {handoff.truncated && (
              <Alert className="border-warning/40 bg-warning/10">
                <AlertDescription className="text-xs text-foreground">
                  {t('invoiceHandoffTruncated', { count: String(handoff.entryCount) })}
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-ref`} className="text-xs">
                {t('invoiceHandoffRefLabel')}
              </Label>
              <Input
                id={`${idPrefix}-ref`}
                value={invoiceRef}
                maxLength={PROJECT_TIME_INVOICE_REF_MAX}
                onChange={(e) => {
                  setInvoiceRefDraft(e.target.value);
                  if (refError) setRefError(false);
                }}
                aria-invalid={refError}
                className="min-h-11"
                data-testid="handoff-invoice-ref-input"
              />
              {refError && <ErrorText>{t('invoiceHandoffRefRequired')}</ErrorText>}
            </div>

            {financeInstalled && (
              <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-xs text-foreground">
                <Checkbox
                  checked={markAsBilled}
                  onCheckedChange={(checked) => setMarkAsBilled(checked === true)}
                  data-testid="handoff-mark-billed-checkbox"
                />
                <span>{t('invoiceHandoffMarkCheckbox')}</span>
              </label>
            )}

            {!financeInstalled && (
              <Alert className="border-border bg-muted/30" data-testid="handoff-finance-off-hint">
                <AlertDescription className="text-xs text-muted-foreground">
                  {t('invoiceHandoffFinanceOffHint')}
                </AlertDescription>
              </Alert>
            )}

            {markBilled.error && <ErrorText>{errorMessage(markBilled.error)}</ErrorText>}

            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
              >
                {t('cancelBtn')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                disabled={!canProceed || markBilled.isPending}
                loading={markBilled.isPending}
                data-testid="handoff-confirm-btn"
              >
                {financeInstalled ? t('invoiceHandoffConfirmBtn') : t('invoiceHandoffMarkOnlyBtn')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
