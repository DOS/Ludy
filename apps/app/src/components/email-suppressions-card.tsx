// SPDX-License-Identifier: AGPL-3.0-only
// Org Suppression List Manager card on /$slug/email?tab=domains (#11818):
// Paginated org-scoped view of active mail_suppression rows (zero plaintext email leakage),
// manual suppression add (delegated via email.suppression.add -> kernel.mail.suppression.add),
// and safe R2 removal strictly limited to manual suppressions (complaint, hard_bounce, erasure locked).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  EMAIL_SUPPRESSION_DEFAULT_LIMIT,
  EMAIL_SUPPRESSION_MAX_OFFSET,
  EMAIL_SUPPRESSION_REASONS,
  EMAIL_SUPPRESSION_ITEM_SCOPES,
  EMAIL_SUPPRESSION_SCOPES,
  type EmailSuppressionItem,
  type EmailSuppressionListResult,
  type EmailSuppressionReason,
  type EmailSuppressionItemScope,
  type EmailSuppressionScope,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const REASON_VARIANT: Record<EmailSuppressionReason, 'destructive' | 'outline' | 'secondary'> = {
  complaint: 'destructive',
  hard_bounce: 'destructive',
  erasure: 'destructive',
  unsubscribe_all: 'outline',
  provider: 'outline',
  manual: 'secondary',
};

const refreshSuppressions = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.email.suppressions.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.email.contacts.key() }),
  ]);

export interface EmailSuppressionsViewProps {
  data: EmailSuppressionListResult | undefined;
  isLoading: boolean;
  loadError: unknown;
  searchEmail: string;
  onSearchEmailChange: (value: string) => void;
  scopeFilter: '' | EmailSuppressionItemScope;
  onScopeFilterChange: (value: '' | EmailSuppressionItemScope) => void;
  reasonFilter: '' | EmailSuppressionReason;
  onReasonFilterChange: (value: '' | EmailSuppressionReason) => void;
  onClearFilters: () => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  addEmail: string;
  onAddEmailChange: (value: string) => void;
  addScope: EmailSuppressionScope;
  onAddScopeChange: (value: EmailSuppressionScope) => void;
  onSubmitAdd: (e: FormEvent<HTMLFormElement>) => void;
  addPending: boolean;
  addError: unknown;
  liftTarget: EmailSuppressionItem | null;
  onSelectLiftTarget: (item: EmailSuppressionItem | null) => void;
  liftReason: string;
  onLiftReasonChange: (value: string) => void;
  onConfirmLift: (e: FormEvent<HTMLFormElement>) => void;
  liftPending: boolean;
  liftError: unknown;
}

export function EmailSuppressionsView({
  data,
  isLoading,
  loadError,
  searchEmail,
  onSearchEmailChange,
  scopeFilter,
  onScopeFilterChange,
  reasonFilter,
  onReasonFilterChange,
  onClearFilters,
  onPrevPage,
  onNextPage,
  addEmail,
  onAddEmailChange,
  addScope,
  onAddScopeChange,
  onSubmitAdd,
  addPending,
  addError,
  liftTarget,
  onSelectLiftTarget,
  liftReason,
  onLiftReasonChange,
  onConfirmLift,
  liftPending,
  liftError,
}: EmailSuppressionsViewProps) {
  const t = useTranslations('email.suppressions');
  const tCommon = useTranslations('common');
  const tFilters = useTranslations('social.filters');
  const { dateTime } = useFormat();

  const searchId = useId();
  const scopeFilterId = useId();
  const reasonFilterId = useId();
  const addEmailId = useId();
  const addScopeId = useId();
  const liftReasonId = useId();

  const total = data?.total ?? 0;
  const limit = data?.limit ?? EMAIL_SUPPRESSION_DEFAULT_LIMIT;
  const offset = data?.offset ?? 0;
  const items = data?.suppressions ?? [];
  const rangeStart = total === 0 || items.length === 0 ? 0 : offset + 1;
  const rangeEnd = items.length === 0 ? 0 : Math.min(offset + items.length, total);
  const canPrev = offset > 0;
  const canNext = offset + limit < total && offset + limit <= EMAIL_SUPPRESSION_MAX_OFFSET;
  const hasActiveFilters = Boolean(searchEmail.trim() || scopeFilter || reasonFilter);

  return (
    <Card padding="md" className="space-y-4" data-testid="email-suppressions-card">
      <div className="space-y-1">
        <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
        <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
      </div>

      <form
        className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
        onSubmit={onSubmitAdd}
        data-testid="email-suppression-add-form"
      >
        <p className="text-sm font-medium text-foreground">{t('addTitle')}</p>
        <div className="flex flex-wrap items-end gap-3">
          <Field label={t('addEmailLabel')} id={addEmailId} className="min-w-56 flex-1">
            {(control) => (
              <Input
                {...control}
                type="email"
                required
                maxLength={320}
                autoComplete="off"
                placeholder={t('addEmailPlaceholder')}
                className="min-h-11"
                value={addEmail}
                onChange={(e) => onAddEmailChange(e.target.value)}
              />
            )}
          </Field>
          <div className="min-w-44 space-y-1.5">
            <label htmlFor={addScopeId} className="block text-sm font-medium text-foreground">
              {t('addScopeLabel')}
            </label>
            <NativeSelect
              id={addScopeId}
              className="[&_select]:min-h-11"
              value={addScope}
              onChange={(e) => onAddScopeChange(e.target.value as EmailSuppressionScope)}
            >
              {EMAIL_SUPPRESSION_SCOPES.map((sc) => (
                <NativeSelectOption key={sc} value={sc}>
                  {t(`scope.${sc}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <Button
            type="submit"
            className={TOUCH_BUTTON}
            disabled={addPending || !addEmail.trim()}
            data-testid="email-suppression-add-btn"
          >
            {addPending ? t('addingButton') : t('addButton')}
          </Button>
        </div>
        {addError ? <ErrorText>{errorMessage(addError)}</ErrorText> : null}
      </form>

      <FilterBar
        search={
          <div className="min-w-52 flex-1 space-y-1.5 sm:max-w-xs">
            <label htmlFor={searchId} className="block text-sm font-medium text-foreground">
              {t('searchLabel')}
            </label>
            <Input
              id={searchId}
              type="email"
              className="min-h-11"
              value={searchEmail}
              placeholder={t('searchPlaceholder')}
              onChange={(e) => onSearchEmailChange(e.target.value)}
            />
          </div>
        }
        filters={
          <>
            <div className="space-y-1.5">
              <label htmlFor={scopeFilterId} className="block text-sm font-medium text-foreground">
                {t('filterScopeLabel')}
              </label>
              <NativeSelect
                id={scopeFilterId}
                className="[&_select]:min-h-11"
                value={scopeFilter}
                onChange={(e) => onScopeFilterChange(e.target.value as '' | EmailSuppressionItemScope)}
              >
                <NativeSelectOption value="">{t('allScopes')}</NativeSelectOption>
                {EMAIL_SUPPRESSION_ITEM_SCOPES.map((sc) => (
                  <NativeSelectOption key={sc} value={sc}>
                    {t(`scope.${sc}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={reasonFilterId} className="block text-sm font-medium text-foreground">
                {t('filterReasonLabel')}
              </label>
              <NativeSelect
                id={reasonFilterId}
                className="[&_select]:min-h-11"
                value={reasonFilter}
                onChange={(e) => onReasonFilterChange(e.target.value as '' | EmailSuppressionReason)}
              >
                <NativeSelectOption value="">{t('allReasons')}</NativeSelectOption>
                {EMAIL_SUPPRESSION_REASONS.map((rs) => (
                  <NativeSelectOption key={rs} value={rs}>
                    {t(`reason.${rs}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </>
        }
        hasActiveFilters={hasActiveFilters}
        onClearAll={onClearFilters}
        clearLabel={tFilters('clear')}
      />

      <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground" role="note">
        {t('safetyPolicyNote')}
      </p>

      {loadError ? (
        <ErrorText>{errorMessage(loadError)}</ErrorText>
      ) : isLoading && !data ? (
        <CardSkeleton />
      ) : items.length === 0 && offset === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <div className="space-y-3">
          {items.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
          ) : (
            <div
              tabIndex={0}
              role="region"
              aria-label={t('tableCaption')}
              className="overflow-x-auto rounded-md border border-border"
            >
              <Table className="text-xs" data-testid="email-suppressions-table">
                <TableCaption className="sr-only">{t('tableCaption')}</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('colAddress')}</TableHead>
                    <TableHead scope="col">{t('colScope')}</TableHead>
                    <TableHead scope="col">{t('colReason')}</TableHead>
                    <TableHead scope="col">{t('colCreatedAt')}</TableHead>
                    <TableHead scope="col">{t('colActions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((item) => (
                    <TableRow key={item.id} data-testid="email-suppression-row">
                      <TableCell>
                        <div className="space-y-0.5">
                          {item.maskedEmail && (
                            <p className="font-mono text-xs font-medium text-foreground">{item.maskedEmail}</p>
                          )}
                          <p className="font-mono text-xs text-muted-foreground">
                            {t('hashLabel', { prefix: item.toHashPrefix })}
                          </p>
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{t(`scope.${item.scope}`)}</Badge>
                      </TableCell>
                      <TableCell>
                        <Badge variant={REASON_VARIANT[item.reason]}>{t(`reason.${item.reason}`)}</Badge>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-muted-foreground tabular-nums">
                        {dateTime(item.createdAt)}
                      </TableCell>
                      <TableCell>
                        {item.canLift ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className={TOUCH_BUTTON}
                            data-testid="email-suppression-lift-btn"
                            onClick={() => onSelectLiftTarget(item)}
                          >
                            {t('liftButton')}
                          </Button>
                        ) : (
                          <span
                            className="inline-flex items-center text-xs text-muted-foreground"
                            data-testid="email-suppression-locked-badge"
                          >
                            {item.reason === 'complaint'
                              ? t('lockedComplaint')
                              : item.reason === 'hard_bounce'
                                ? t('lockedHardBounce')
                                : item.reason === 'erasure'
                                  ? t('lockedErasure')
                                  : t('lockedOther')}
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          {(total > 0 || offset > 0) && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="tabular-nums">
                {t('paginationSummary', {
                  start: String(rangeStart),
                  end: String(rangeEnd),
                  total: String(total),
                })}
              </span>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={TOUCH_BUTTON}
                  disabled={!canPrev}
                  onClick={onPrevPage}
                  data-testid="email-suppression-prev-btn"
                >
                  {t('prevPage')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={TOUCH_BUTTON}
                  disabled={!canNext}
                  onClick={onNextPage}
                  data-testid="email-suppression-next-btn"
                >
                  {t('nextPage')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      <Sheet
        open={liftTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onSelectLiftTarget(null);
        }}
      >
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-md" data-testid="email-suppression-lift-sheet">
          {liftTarget && (
            <form className="flex min-h-0 flex-1 flex-col" onSubmit={onConfirmLift}>
              <SheetHeader>
                <SheetTitle>{t('liftDialogTitle')}</SheetTitle>
                <SheetDescription>{t('liftDialogBody')}</SheetDescription>
              </SheetHeader>
              <SheetBody className="space-y-4">
                <div className="rounded-md border border-border bg-muted/30 p-3 text-xs">
                  <p className="font-mono font-medium text-foreground">
                    {liftTarget.maskedEmail ?? t('hashLabel', { prefix: liftTarget.toHashPrefix })}
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    {t(`scope.${liftTarget.scope}`)} · {t(`reason.${liftTarget.reason}`)}
                  </p>
                </div>
                <Field label={t('liftReasonLabel')} id={liftReasonId} hint={t('liftReasonHint')}>
                  {(control) => (
                    <Input
                      {...control}
                      required
                      minLength={3}
                      maxLength={500}
                      className="min-h-11"
                      placeholder={t('liftReasonPlaceholder')}
                      value={liftReason}
                      onChange={(e) => onLiftReasonChange(e.target.value)}
                    />
                  )}
                </Field>
                {liftError ? <ErrorText>{errorMessage(liftError)}</ErrorText> : null}
              </SheetBody>
              <SheetFooter>
                <Button
                  type="button"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  onClick={() => onSelectLiftTarget(null)}
                >
                  {tCommon('cancel')}
                </Button>
                <Button
                  type="submit"
                  variant="destructive"
                  className={TOUCH_BUTTON}
                  disabled={liftPending || liftReason.trim().length < 3}
                  data-testid="email-suppression-lift-confirm-btn"
                >
                  {liftPending ? t('liftingButton') : t('liftConfirmButton')}
                </Button>
              </SheetFooter>
            </form>
          )}
        </SheetContent>
      </Sheet>
    </Card>
  );
}

export function EmailSuppressionsCard() {
  const t = useTranslations('email.suppressions');
  const [searchEmail, setSearchEmail] = useState('');
  const [debouncedSearchEmail, setDebouncedSearchEmail] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'' | EmailSuppressionItemScope>('');
  const [reasonFilter, setReasonFilter] = useState<'' | EmailSuppressionReason>('');
  const [offset, setOffset] = useState(0);

  const [addEmail, setAddEmail] = useState('');
  const [addScope, setAddScope] = useState<EmailSuppressionScope>('marketing');
  const [liftTarget, setLiftTarget] = useState<EmailSuppressionItem | null>(null);
  const [liftReason, setLiftReason] = useState('');

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchEmail(searchEmail.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [searchEmail]);

  const listQuery = useQuery(
    orpc.email.suppressions.queryOptions({
      input: {
        ...(scopeFilter ? { scope: scopeFilter } : {}),
        ...(reasonFilter ? { reason: reasonFilter } : {}),
        ...(debouncedSearchEmail ? { email: debouncedSearchEmail } : {}),
        limit: EMAIL_SUPPRESSION_DEFAULT_LIMIT,
        offset,
      },
    }),
  );

  const addMutation = useMutation(
    orpc.email.addSuppression.mutationOptions({
      onSuccess: async (res) => {
        setAddEmail('');
        toast(res.added ? t('addedToast') : t('alreadySuppressedToast'));
        await refreshSuppressions();
      },
    }),
  );

  const removeMutation = useMutation(
    orpc.email.removeSuppression.mutationOptions({
      onSuccess: async () => {
        setLiftTarget(null);
        setLiftReason('');
        if (listQuery.data && listQuery.data.suppressions.length <= 1 && offset > 0) {
          setOffset((prev) => Math.max(0, prev - EMAIL_SUPPRESSION_DEFAULT_LIMIT));
        }
        toast(t('liftedToast'));
        await refreshSuppressions();
      },
    }),
  );

  const handleSearchChange = (value: string) => {
    setSearchEmail(value);
    setOffset(0);
  };

  const handleScopeFilterChange = (value: '' | EmailSuppressionItemScope) => {
    setScopeFilter(value);
    setOffset(0);
  };

  const handleReasonFilterChange = (value: '' | EmailSuppressionReason) => {
    setReasonFilter(value);
    setOffset(0);
  };

  const handleClearFilters = () => {
    setSearchEmail('');
    setDebouncedSearchEmail('');
    setScopeFilter('');
    setReasonFilter('');
    setOffset(0);
  };

  const handleSubmitAdd = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = addEmail.trim();
    if (!trimmed) return;
    addMutation.mutate({
      email: trimmed,
      scope: addScope,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleConfirmLift = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!liftTarget || liftReason.trim().length < 3) return;
    removeMutation.mutate({
      id: liftTarget.id,
      reason: liftReason.trim(),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <EmailSuppressionsView
      data={listQuery.data}
      isLoading={listQuery.isLoading}
      loadError={listQuery.error}
      searchEmail={searchEmail}
      onSearchEmailChange={handleSearchChange}
      scopeFilter={scopeFilter}
      onScopeFilterChange={handleScopeFilterChange}
      reasonFilter={reasonFilter}
      onReasonFilterChange={handleReasonFilterChange}
      onClearFilters={handleClearFilters}
      onPrevPage={() => setOffset((prev) => Math.max(0, prev - EMAIL_SUPPRESSION_DEFAULT_LIMIT))}
      onNextPage={() =>
        setOffset((prev) => Math.min(EMAIL_SUPPRESSION_MAX_OFFSET, prev + EMAIL_SUPPRESSION_DEFAULT_LIMIT))
      }
      addEmail={addEmail}
      onAddEmailChange={setAddEmail}
      addScope={addScope}
      onAddScopeChange={setAddScope}
      onSubmitAdd={handleSubmitAdd}
      addPending={addMutation.isPending}
      addError={addMutation.error}
      liftTarget={liftTarget}
      onSelectLiftTarget={(item) => {
        setLiftTarget(item);
        setLiftReason('');
        removeMutation.reset();
      }}
      liftReason={liftReason}
      onLiftReasonChange={setLiftReason}
      onConfirmLift={handleConfirmLift}
      liftPending={removeMutation.isPending}
      liftError={removeMutation.error}
    />
  );
}
