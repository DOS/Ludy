// SPDX-License-Identifier: AGPL-3.0-only
// 1-screen editable Batch Review & Confirm spreadsheet table for bulk archived contracts and pending AI proposals (Wave 52B, #12961).
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { SIGN_OBLIGATION_BATCH_CONFIRM_MAX } from '@ludy/kernel-contract';
import { CoworkerAttribution } from '../proposal-surface.tsx';
import {
  BULK_REVIEW_CURRENCIES,
  buildBatchConfirmPayload,
  validateSelectedBulkReviewRows,
  type BatchConfirmPayloadItem,
  type BulkReviewRow,
  type BulkReviewRowErrors,
} from '../../features/sign/bulk-archive-review.ts';

export interface BulkArchiveReviewTableProps {
  rows: readonly BulkReviewRow[];
  onChangeRow: (envelopeId: string, patch: Partial<BulkReviewRow>) => void;
  onToggleAll: (selected: boolean) => void;
  onConfirmSelected: (items: BatchConfirmPayloadItem[]) => void | Promise<void>;
  confirming?: boolean | undefined;
  errorText?: string | null | undefined;
  aiOffFallback?: boolean | undefined;
  onOpenEnvelope?: ((envelopeId: string) => void) | undefined;
  className?: string | undefined;
}

function currencyOptionsForRow(rowCurrency: string): readonly string[] {
  const normalized = rowCurrency.trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(normalized) && !(BULK_REVIEW_CURRENCIES as readonly string[]).includes(normalized)) {
    return [...BULK_REVIEW_CURRENCIES, normalized];
  }
  return BULK_REVIEW_CURRENCIES;
}

function rowErrorMessage(
  field: keyof BulkReviewRowErrors,
  code: string | undefined,
  t: (key: string) => string,
): string | null {
  if (!code) return null;
  if (field === 'counterpartyTaxCode' && code === 'invalid_mst') return t('errorInvalidMst');
  if (field === 'contractValue' && code === 'invalid_value') return t('errorInvalidValue');
  if (field === 'effectiveDate' && code === 'invalid_date') return t('errorInvalidDate');
  if (field === 'expiryDate' && code === 'invalid_date') return t('errorInvalidDate');
  if (field === 'expiryDate' && code === 'expiry_before_effective') return t('errorExpiryBeforeEffective');
  if (field === 'renewalNoticeDays' && code === 'invalid_notice_days') return t('errorInvalidNoticeDays');
  return null;
}

export function BulkArchiveReviewTable({
  rows,
  onChangeRow,
  onToggleAll,
  onConfirmSelected,
  confirming = false,
  errorText = null,
  aiOffFallback = false,
  onOpenEnvelope,
  className,
}: BulkArchiveReviewTableProps) {
  const t = useTranslations('sign.bulkArchiveReview');
  const tObl = useTranslations('sign.obligations');

  const unconfirmedRows = useMemo(() => rows.filter((r) => !r.confirmed), [rows]);
  const validation = useMemo(() => validateSelectedBulkReviewRows(rows), [rows]);
  const payload = useMemo(() => buildBatchConfirmPayload(rows), [rows]);

  const selectedUnconfirmedCount = validation.selectedCount;
  const selectableCount = Math.min(unconfirmedRows.length, SIGN_OBLIGATION_BATCH_CONFIRM_MAX);
  const allSelected = selectableCount > 0 && selectedUnconfirmedCount >= selectableCount;
  const someSelected = selectedUnconfirmedCount > 0 && !allSelected;
  const allConfirmed = rows.length > 0 && unconfirmedRows.length === 0;
  const exceedsBatchCap = unconfirmedRows.length > SIGN_OBLIGATION_BATCH_CONFIRM_MAX;

  const canConfirm = !confirming && payload.length > 0 && !validation.hasAnyError;

  return (
    <div className={cn('min-w-0 space-y-3', className)} data-testid="sign-bulk-review-table-container">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
            {t('reviewTableHeading', { count: String(rows.length) })}
          </p>
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{t('reviewTableHint')}</p>
        </div>
        <Button
          type="button"
          variant="default"
          className="h-auto min-h-11 shrink-0 whitespace-normal [overflow-wrap:anywhere] md:min-h-9"
          disabled={!canConfirm}
          loading={confirming}
          onClick={() => void onConfirmSelected(payload)}
          data-testid="sign-bulk-review-confirm-btn"
        >
          {confirming
            ? t('confirmingButton')
            : t('confirmSelectedButton', { count: String(payload.length) })}
        </Button>
      </div>

      {aiOffFallback ? (
        <Alert data-testid="sign-bulk-review-ai-off-notice">
          <AlertDescription className="text-xs [overflow-wrap:anywhere]">{t('aiOffPrefillNotice')}</AlertDescription>
        </Alert>
      ) : null}

      {exceedsBatchCap ? (
        <Alert data-testid="sign-bulk-review-batch-cap-notice">
          <AlertDescription className="text-xs [overflow-wrap:anywhere]">
            {t('batchLimitNote', { max: String(SIGN_OBLIGATION_BATCH_CONFIRM_MAX) })}
          </AlertDescription>
        </Alert>
      ) : null}

      {allConfirmed ? (
        <Alert data-testid="sign-bulk-review-all-confirmed">
          <AlertDescription className="text-xs [overflow-wrap:anywhere]">{t('allConfirmedNotice')}</AlertDescription>
        </Alert>
      ) : null}

      {validation.hasAnyError ? (
        <Alert variant="destructive" data-testid="sign-bulk-review-validation-error">
          <AlertDescription className="text-xs [overflow-wrap:anywhere]">{t('validationSummary')}</AlertDescription>
        </Alert>
      ) : null}

      {errorText ? (
        <Alert variant="destructive" data-testid="sign-bulk-review-submit-error">
          <AlertDescription className="text-xs [overflow-wrap:anywhere]">{errorText}</AlertDescription>
        </Alert>
      ) : null}

      <div className="min-w-0 rounded-lg border border-border bg-card">
        <Table
          container={{
            tabIndex: 0,
            role: 'region',
            'aria-label': t('reviewTableHeading', { count: String(rows.length) }),
            className: 'max-h-[55vh] overflow-auto',
          }}
          className="max-md:block"
          data-testid="sign-bulk-review-table"
        >
          <TableHeader className="sticky top-0 z-10 bg-muted/95 max-md:sr-only">
            <TableRow>
              <TableHead className="w-10 px-2">
                <Checkbox
                  checked={allSelected}
                  indeterminate={someSelected}
                  disabled={confirming || selectableCount === 0}
                  aria-label={t('selectAllAria')}
                  onCheckedChange={(checked) => onToggleAll(Boolean(checked))}
                  data-testid="sign-bulk-review-select-all"
                />
              </TableHead>
              <TableHead className="min-w-44">{t('colTitle')}</TableHead>
              <TableHead className="min-w-40">{t('colCounterparty')}</TableHead>
              <TableHead className="min-w-32">{t('colMst')}</TableHead>
              <TableHead className="min-w-32">{t('colValue')}</TableHead>
              <TableHead className="min-w-24">{t('colCurrency')}</TableHead>
              <TableHead className="min-w-36">{t('colEffective')}</TableHead>
              <TableHead className="min-w-36">{t('colExpiry')}</TableHead>
              <TableHead className="min-w-24">{t('colNoticeDays')}</TableHead>
              <TableHead className="min-w-24">{t('colAutoRenew')}</TableHead>
            </TableRow>
          </TableHeader>

          <TableBody className="max-md:block max-md:divide-y max-md:divide-border">
            {rows.map((row) => {
              const rowErrors = validation.errorsByEnvelopeId[row.envelopeId] ?? {};
              const rowDisabled = confirming || row.confirmed;
              const mstErr = rowErrorMessage('counterpartyTaxCode', rowErrors.counterpartyTaxCode, (k) => t(k as never));
              const valErr = rowErrorMessage('contractValue', rowErrors.contractValue, (k) => t(k as never));
              const effErr = rowErrorMessage('effectiveDate', rowErrors.effectiveDate, (k) => t(k as never));
              const expErr = rowErrorMessage('expiryDate', rowErrors.expiryDate, (k) => t(k as never));
              const noticeErr = rowErrorMessage('renewalNoticeDays', rowErrors.renewalNoticeDays, (k) => t(k as never));
              const currencies = currencyOptionsForRow(row.currency);

              return (
                <TableRow
                  key={row.envelopeId}
                  data-testid={`sign-bulk-review-row-${row.envelopeId}`}
                  data-state={row.selected && !row.confirmed ? 'selected' : undefined}
                  className={cn(
                    'align-top max-md:grid max-md:grid-cols-1 max-md:gap-2.5 max-md:p-3',
                    row.confirmed ? 'opacity-65' : undefined,
                  )}
                >
                  <TableCell className="px-2 pt-3 max-md:flex max-md:items-center max-md:justify-between max-md:border-0 max-md:p-0">
                    <div className="flex min-h-11 items-center gap-2 md:min-h-9">
                      <Checkbox
                        checked={row.selected && !row.confirmed}
                        disabled={
                          rowDisabled ||
                          (!row.selected && selectedUnconfirmedCount >= SIGN_OBLIGATION_BATCH_CONFIRM_MAX)
                        }
                        aria-label={t('selectRowAria', { title: row.title })}
                        onCheckedChange={(checked) =>
                          onChangeRow(row.envelopeId, { selected: Boolean(checked) })
                        }
                        data-testid={`sign-bulk-review-select-${row.envelopeId}`}
                      />
                      <span className="text-xs font-medium text-muted-foreground md:hidden">{t('colSelect')}</span>
                    </div>
                  </TableCell>

                  <TableCell className="min-w-0 max-md:flex max-md:flex-col max-md:gap-1.5 max-md:border-0 max-md:p-0">
                    <div className="min-w-0 space-y-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {onOpenEnvelope ? (
                          <Button
                            type="button"
                            variant="link"
                            size="sm"
                            className="h-auto min-h-11 max-w-full whitespace-normal px-0 py-0 text-left text-xs font-medium [overflow-wrap:anywhere] md:min-h-6"
                            onClick={() => onOpenEnvelope(row.envelopeId)}
                            data-testid={`sign-bulk-review-open-envelope-${row.envelopeId}`}
                          >
                            {row.title}
                          </Button>
                        ) : (
                          <span className="whitespace-normal text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                            {row.title}
                          </span>
                        )}
                        {row.confirmed ? (
                          <Badge variant="secondary" data-testid={`sign-bulk-review-confirmed-${row.envelopeId}`}>
                            {t('confirmedBadge')}
                          </Badge>
                        ) : null}
                      </div>

                      {row.proposedByAi ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <CoworkerAttribution
                            coworker="gm"
                            showRole={false}
                            badgeLabel={t('vyProposalBadge')}
                            badgeVariant="proposal"
                            badgeTestId={`sign-bulk-review-vy-badge-${row.envelopeId}`}
                            className="text-xs"
                          />
                          {row.citations.length > 0 ? (
                            <Popover>
                              <PopoverTrigger
                                render={
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className="h-auto min-h-11 whitespace-normal px-1.5 py-0.5 text-xs [overflow-wrap:anywhere] md:min-h-7"
                                    data-testid={`sign-bulk-review-citation-btn-${row.envelopeId}`}
                                  />
                                }
                              >
                                {t('citationButtonLabel', { count: String(row.citations.length) })}
                              </PopoverTrigger>
                              <PopoverContent
                                align="start"
                                data-testid={`sign-bulk-review-citation-popover-${row.envelopeId}`}
                                className="w-80 max-w-[calc(100vw-2rem)] space-y-2"
                              >
                                <PopoverTitle>{t('citationTitle')}</PopoverTitle>
                                <ul className="space-y-2 text-xs">
                                  {row.citations.map((cit, idx) => (
                                    <li
                                      key={`${cit.field}-${idx}`}
                                      className="space-y-0.5 rounded-md border border-border bg-muted/30 p-2"
                                    >
                                      <div className="flex flex-wrap items-center justify-between gap-1">
                                        <span className="font-medium text-foreground">
                                          {tObl(`citationField.${cit.field}` as never)}
                                        </span>
                                        {cit.pageNumber !== null ? (
                                          <Badge variant="outline">
                                            {t('citationPage', { page: String(cit.pageNumber) })}
                                          </Badge>
                                        ) : null}
                                      </div>
                                      <p className="text-muted-foreground [overflow-wrap:anywhere]">
                                        "{cit.quoteExcerpt}"
                                      </p>
                                    </li>
                                  ))}
                                </ul>
                              </PopoverContent>
                            </Popover>
                          ) : null}
                          {row.obligations.length > 0 || row.depositProposal ? (
                            <Popover>
                              <PopoverTrigger
                                render={
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="h-auto min-h-11 whitespace-normal px-1.5 py-0.5 text-xs [overflow-wrap:anywhere] md:min-h-7"
                                    data-testid={`sign-bulk-review-obligations-btn-${row.envelopeId}`}
                                  />
                                }
                              >
                                {t('obligationsButtonLabel', { count: String(row.obligations.length) })}
                              </PopoverTrigger>
                              <PopoverContent
                                align="start"
                                data-testid={`sign-bulk-review-obligations-popover-${row.envelopeId}`}
                                className="w-80 max-w-[calc(100vw-2rem)] space-y-2"
                              >
                                <PopoverTitle>{t('obligationsTitle')}</PopoverTitle>
                                {row.obligations.length > 0 ? (
                                  <ul className="space-y-2 text-xs">
                                    {row.obligations.map((obl, idx) => (
                                      <li
                                        key={`${obl.id ?? obl.title}-${idx}`}
                                        className="space-y-1 rounded-md border border-border bg-muted/30 p-2"
                                      >
                                        <div className="flex items-start justify-between gap-2">
                                          <span className="min-w-0 flex-1 font-medium text-foreground [overflow-wrap:anywhere]">
                                            {obl.title}
                                          </span>
                                          {!rowDisabled ? (
                                            <Button
                                              type="button"
                                              variant="ghost"
                                              size="sm"
                                              className="h-auto min-h-11 shrink-0 whitespace-normal px-1.5 py-0.5 text-xs [overflow-wrap:anywhere] md:min-h-7"
                                              onClick={() =>
                                                onChangeRow(row.envelopeId, {
                                                  obligations: row.obligations.filter((_, i) => i !== idx),
                                                })
                                              }
                                              data-testid={`sign-bulk-review-remove-obligation-${row.envelopeId}-${idx}`}
                                            >
                                              {t('obligationsRemoveButton')}
                                            </Button>
                                          ) : null}
                                        </div>
                                        <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                                          {obl.dueDate ? <span className="tabular-nums">{obl.dueDate}</span> : null}
                                          {obl.pageNumber !== null ? (
                                            <Badge variant="outline">
                                              {t('citationPage', { page: String(obl.pageNumber) })}
                                            </Badge>
                                          ) : null}
                                        </div>
                                        {obl.quoteExcerpt ? (
                                          <p className="text-muted-foreground [overflow-wrap:anywhere]">
                                            "{obl.quoteExcerpt}"
                                          </p>
                                        ) : null}
                                      </li>
                                    ))}
                                  </ul>
                                ) : null}
                                {row.depositProposal ? (
                                  <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                    {t('depositClauseNote', {
                                      amount: [row.depositProposal.amount, row.depositProposal.currency]
                                        .filter(Boolean)
                                        .join(' ') || '-',
                                    })}
                                  </p>
                                ) : null}
                              </PopoverContent>
                            </Popover>
                          ) : null}
                        </div>
                      ) : row.deterministicPrefill ? (
                        <Badge variant="outline" data-testid={`sign-bulk-review-deterministic-badge-${row.envelopeId}`}>
                          {t('deterministicBadge')}
                        </Badge>
                      ) : null}
                    </div>
                  </TableCell>

                  <TableCell className="min-w-0 max-md:flex max-md:flex-col max-md:gap-1 max-md:border-0 max-md:p-0">
                    <Label
                      htmlFor={`review-cp-${row.envelopeId}`}
                      className="text-xs text-muted-foreground md:sr-only"
                    >
                      {t('colCounterparty')}
                    </Label>
                    <Input
                      id={`review-cp-${row.envelopeId}`}
                      value={row.counterpartyName}
                      placeholder={t('counterpartyPlaceholder')}
                      maxLength={300}
                      disabled={rowDisabled}
                      onChange={(e) => onChangeRow(row.envelopeId, { counterpartyName: e.target.value })}
                      className="min-h-11 md:min-h-9"
                      data-testid={`sign-bulk-review-counterparty-${row.envelopeId}`}
                    />
                  </TableCell>

                  <TableCell className="min-w-0 max-md:flex max-md:flex-col max-md:gap-1 max-md:border-0 max-md:p-0">
                    <Label
                      htmlFor={`review-mst-${row.envelopeId}`}
                      className="text-xs text-muted-foreground md:sr-only"
                    >
                      {t('colMst')}
                    </Label>
                    <Input
                      id={`review-mst-${row.envelopeId}`}
                      value={row.counterpartyTaxCode}
                      placeholder={t('mstPlaceholder')}
                      inputMode="numeric"
                      aria-invalid={Boolean(mstErr)}
                      disabled={rowDisabled}
                      onChange={(e) => onChangeRow(row.envelopeId, { counterpartyTaxCode: e.target.value })}
                      className="min-h-11 font-mono md:min-h-9"
                      data-testid={`sign-bulk-review-mst-${row.envelopeId}`}
                    />
                    {mstErr ? (
                      <p
                        className="mt-1 whitespace-normal text-xs text-destructive [overflow-wrap:anywhere]"
                        role="alert"
                        data-testid={`sign-bulk-review-mst-error-${row.envelopeId}`}
                      >
                        {mstErr}
                      </p>
                    ) : null}
                  </TableCell>

                  <TableCell className="min-w-0 max-md:flex max-md:flex-col max-md:gap-1 max-md:border-0 max-md:p-0">
                    <Label
                      htmlFor={`review-val-${row.envelopeId}`}
                      className="text-xs text-muted-foreground md:sr-only"
                    >
                      {t('colValue')}
                    </Label>
                    <Input
                      id={`review-val-${row.envelopeId}`}
                      value={row.contractValue}
                      placeholder={t('valuePlaceholder')}
                      inputMode="decimal"
                      aria-invalid={Boolean(valErr)}
                      disabled={rowDisabled}
                      onChange={(e) => onChangeRow(row.envelopeId, { contractValue: e.target.value })}
                      className="min-h-11 text-right tabular-nums md:min-h-9"
                      data-testid={`sign-bulk-review-value-${row.envelopeId}`}
                    />
                    {valErr ? (
                      <p
                        className="mt-1 whitespace-normal text-xs text-destructive [overflow-wrap:anywhere]"
                        role="alert"
                        data-testid={`sign-bulk-review-value-error-${row.envelopeId}`}
                      >
                        {valErr}
                      </p>
                    ) : null}
                  </TableCell>

                  <TableCell className="min-w-0 max-md:flex max-md:flex-col max-md:gap-1 max-md:border-0 max-md:p-0">
                    <Label
                      htmlFor={`review-cur-${row.envelopeId}`}
                      className="text-xs text-muted-foreground md:sr-only"
                    >
                      {t('colCurrency')}
                    </Label>
                    <NativeSelect
                      id={`review-cur-${row.envelopeId}`}
                      value={row.currency}
                      disabled={rowDisabled}
                      onChange={(e) => onChangeRow(row.envelopeId, { currency: e.target.value })}
                      className="min-h-11 w-full md:min-h-9"
                      data-testid={`sign-bulk-review-currency-${row.envelopeId}`}
                    >
                      {currencies.map((code) => (
                        <NativeSelectOption key={code} value={code}>
                          {code}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </TableCell>

                  <TableCell className="min-w-0 max-md:flex max-md:flex-col max-md:gap-1 max-md:border-0 max-md:p-0">
                    <Label
                      htmlFor={`review-eff-${row.envelopeId}`}
                      className="text-xs text-muted-foreground md:sr-only"
                    >
                      {t('colEffective')}
                    </Label>
                    <Input
                      id={`review-eff-${row.envelopeId}`}
                      type="date"
                      value={row.effectiveDate}
                      aria-invalid={Boolean(effErr)}
                      disabled={rowDisabled}
                      onChange={(e) => onChangeRow(row.envelopeId, { effectiveDate: e.target.value })}
                      className="min-h-11 md:min-h-9"
                      data-testid={`sign-bulk-review-effective-${row.envelopeId}`}
                    />
                    {effErr ? (
                      <p className="mt-1 whitespace-normal text-xs text-destructive [overflow-wrap:anywhere]" role="alert">
                        {effErr}
                      </p>
                    ) : null}
                  </TableCell>

                  <TableCell className="min-w-0 max-md:flex max-md:flex-col max-md:gap-1 max-md:border-0 max-md:p-0">
                    <Label
                      htmlFor={`review-exp-${row.envelopeId}`}
                      className="text-xs text-muted-foreground md:sr-only"
                    >
                      {t('colExpiry')}
                    </Label>
                    <Input
                      id={`review-exp-${row.envelopeId}`}
                      type="date"
                      value={row.expiryDate}
                      aria-invalid={Boolean(expErr)}
                      disabled={rowDisabled}
                      onChange={(e) => onChangeRow(row.envelopeId, { expiryDate: e.target.value })}
                      className="min-h-11 md:min-h-9"
                      data-testid={`sign-bulk-review-expiry-${row.envelopeId}`}
                    />
                    {expErr ? (
                      <p
                        className="mt-1 whitespace-normal text-xs text-destructive [overflow-wrap:anywhere]"
                        role="alert"
                        data-testid={`sign-bulk-review-expiry-error-${row.envelopeId}`}
                      >
                        {expErr}
                      </p>
                    ) : null}
                  </TableCell>

                  <TableCell className="min-w-0 max-md:flex max-md:flex-col max-md:gap-1 max-md:border-0 max-md:p-0">
                    <Label
                      htmlFor={`review-notice-${row.envelopeId}`}
                      className="text-xs text-muted-foreground md:sr-only"
                    >
                      {t('colNoticeDays')}
                    </Label>
                    <Input
                      id={`review-notice-${row.envelopeId}`}
                      type="number"
                      min={0}
                      max={365}
                      value={row.renewalNoticeDays}
                      placeholder={t('noticeDaysPlaceholder')}
                      aria-invalid={Boolean(noticeErr)}
                      disabled={rowDisabled}
                      onChange={(e) => onChangeRow(row.envelopeId, { renewalNoticeDays: e.target.value })}
                      className="min-h-11 tabular-nums md:min-h-9"
                      data-testid={`sign-bulk-review-notice-${row.envelopeId}`}
                    />
                    {noticeErr ? (
                      <p className="mt-1 whitespace-normal text-xs text-destructive [overflow-wrap:anywhere]" role="alert">
                        {noticeErr}
                      </p>
                    ) : null}
                  </TableCell>

                  <TableCell className="pt-3 max-md:flex max-md:items-center max-md:gap-2 max-md:border-0 max-md:p-0">
                    <div className="flex min-h-11 items-center gap-2 md:min-h-9">
                      <Checkbox
                        id={`review-auto-${row.envelopeId}`}
                        checked={row.autoRenew}
                        disabled={rowDisabled}
                        aria-label={`${t('colAutoRenew')} ${row.title}`}
                        onCheckedChange={(checked) => onChangeRow(row.envelopeId, { autoRenew: Boolean(checked) })}
                        data-testid={`sign-bulk-review-autorenew-${row.envelopeId}`}
                      />
                      <Label htmlFor={`review-auto-${row.envelopeId}`} className="text-xs text-muted-foreground md:hidden">
                        {t('colAutoRenew')}
                      </Label>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
