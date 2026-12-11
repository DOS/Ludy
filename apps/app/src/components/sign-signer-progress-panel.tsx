// SPDX-License-Identifier: AGPL-3.0-only
// Signer-level progress tracking panel inside the Waiting tab (Wave 7 / Package W / Slice 40, #7963).
// Displays deterministic signer buckets (not_opened, opened_not_signed, expiring_soon, signed),
// Email / Zalo OA channel badges, 1-click remind via sign.envelope.remind, and auto-pause for signed signers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_REMINDER_TEMPLATE_CATEGORIES,
  SIGN_REMIND_MESSAGE_MAX,
  SIGN_REMIND_SUBJECT_MAX,
  type SignReminderTemplateCategory,
  type SignReminderTemplatesMap,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  signApi,
  type SignEnvelopeSignerProgressResult,
  type SignSignerProgressBucket,
  type SignSignerProgressItem,
} from '../lib/sign-api.ts';
import {
  inferContractReminderCategory,
  interpolateReminderTemplate,
  isCategoryCustomized,
  resolveReminderTemplate,
} from '../lib/sign-reminder-templates.ts';
import {
  SIGNER_PROGRESS_STAFF_ALL,
  filterSignerProgressByStaff,
  summarizeSignerProgressByStaff,
  type SignerProgressStaffSummary,
} from '../lib/sign-signer-progress-staff.ts';
import { toast } from '../lib/toast.ts';
import { DataTable, Empty, ErrorText, TableSkeleton } from './ui.tsx';

export type SignerProgressFilterBucket = 'all' | SignSignerProgressBucket;
export type WaitingSubView = 'envelopes' | 'signers';
export type SignerProgressTemplateSelection = 'auto' | SignReminderTemplateCategory;

/**
 * Resolves optional `{ subject, message }` overrides for 1-click remind in Signer Progress.
 * In `auto` mode with no customized template for the inferred category, returns `undefined`
 * so the server preserves its default reminder copy and org `defaultReminderNote`.
 */
export function resolveSignerProgressRemindOptions(input: {
  templateCategory: SignerProgressTemplateSelection;
  savedTemplates: SignReminderTemplatesMap | null | undefined;
  item: Pick<SignSignerProgressItem, 'signerName' | 'envelopeTitle' | 'expiresAt'>;
  deadlineText: string | null;
  locale: 'vi' | 'en';
}): { subject: string; message: string } | undefined {
  const category: SignReminderTemplateCategory =
    input.templateCategory === 'auto'
      ? inferContractReminderCategory(input.item.envelopeTitle)
      : input.templateCategory;

  if (input.templateCategory === 'auto' && !isCategoryCustomized(category, input.savedTemplates)) {
    return undefined;
  }

  const tpl = resolveReminderTemplate(category, input.savedTemplates, input.locale);
  const vars = {
    signerName: input.item.signerName,
    contractTitle: input.item.envelopeTitle,
    deadlineText: input.deadlineText,
  };
  return {
    subject: interpolateReminderTemplate(tpl.emailSubject, vars, input.locale).slice(0, SIGN_REMIND_SUBJECT_MAX),
    message: interpolateReminderTemplate(tpl.emailBody, vars, input.locale).slice(0, SIGN_REMIND_MESSAGE_MAX),
  };
}

export interface WaitingViewToggleProps {
  value: WaitingSubView;
  onChange: (next: WaitingSubView) => void;
}

export function WaitingViewToggle({ value, onChange }: WaitingViewToggleProps) {
  const t = useTranslations('sign');
  return (
    <div
      role="group"
      aria-label={t('signerProgress.viewSwitchLabel')}
      data-testid="sign-waiting-view-toggle"
      className="mb-3 inline-flex items-center rounded-lg border border-border bg-muted/40 p-1"
    >
      <Button
        type="button"
        size="sm"
        variant={value === 'envelopes' ? 'secondary' : 'ghost'}
        className="max-md:min-h-11"
        aria-pressed={value === 'envelopes'}
        data-testid="sign-waiting-view-envelopes"
        onClick={() => onChange('envelopes')}
      >
        {t('signerProgress.viewByEnvelope')}
      </Button>
      <Button
        type="button"
        size="sm"
        variant={value === 'signers' ? 'secondary' : 'ghost'}
        className="max-md:min-h-11"
        aria-pressed={value === 'signers'}
        data-testid="sign-waiting-view-signers"
        onClick={() => onChange('signers')}
      >
        {t('signerProgress.viewBySigner')}
      </Button>
    </div>
  );
}

function bucketBadgeVariant(
  bucket: SignSignerProgressBucket,
): 'destructive' | 'warning' | 'secondary' | 'success' | 'outline' {
  switch (bucket) {
    case 'expiring_soon':
      return 'destructive';
    case 'opened_not_signed':
      return 'warning';
    case 'not_opened':
      return 'secondary';
    case 'signed':
      return 'success';
  }
}

export interface SignSignerProgressPanelViewProps {
  slug?: string | undefined;
  canWriteSign?: boolean | undefined;
  data?: SignEnvelopeSignerProgressResult | undefined;
  isLoading: boolean;
  isError: boolean;
  errorText?: string | undefined;
  bucketFilter: SignerProgressFilterBucket;
  onBucketFilterChange: (next: SignerProgressFilterBucket) => void;
  remindingSignerId: string | null;
  onRemind: (item: SignSignerProgressItem) => void;
  templateCategory?: SignerProgressTemplateSelection | undefined;
  onTemplateCategoryChange?: ((next: SignerProgressTemplateSelection) => void) | undefined;
  staffFilter?: string | undefined;
  onStaffFilterChange?: ((next: string) => void) | undefined;
  currentUserId?: string | null | undefined;
}

export function SignSignerProgressPanelView({
  slug,
  canWriteSign = false,
  data,
  isLoading,
  isError,
  errorText,
  bucketFilter,
  onBucketFilterChange,
  remindingSignerId,
  onRemind,
  templateCategory = 'auto',
  onTemplateCategoryChange,
  staffFilter = SIGNER_PROGRESS_STAFF_ALL,
  onStaffFilterChange,
  currentUserId = null,
}: SignSignerProgressPanelViewProps) {
  const t = useTranslations('sign');
  const f = useFormat();
  const templateSelectId = useId();
  const staffSelectId = useId();

  const counts = data?.counts ?? {
    all: 0,
    not_opened: 0,
    opened_not_signed: 0,
    expiring_soon: 0,
    signed: 0,
  };
  const allItems = data?.items ?? [];
  const staffFallbackLabel = t('signerProgress.staffFallback');
  const staffSummaries: readonly SignerProgressStaffSummary[] = summarizeSignerProgressByStaff(
    allItems,
    staffFallbackLabel,
  );
  const items = filterSignerProgressByStaff(allItems, staffFilter);
  const isMineActive = Boolean(currentUserId && staffFilter === currentUserId);
  const hasCurrentUserOption = Boolean(
    currentUserId && staffSummaries.some((summary) => summary.staffKey === currentUserId),
  );

  const filterChips: ReadonlyArray<{ key: SignerProgressFilterBucket; label: string }> = [
    { key: 'all', label: t('signerProgress.filterAll', { count: String(counts.all) }) },
    { key: 'not_opened', label: t('signerProgress.filterNotOpened', { count: String(counts.not_opened) }) },
    {
      key: 'opened_not_signed',
      label: t('signerProgress.filterOpenedNotSigned', { count: String(counts.opened_not_signed) }),
    },
    {
      key: 'expiring_soon',
      label: t('signerProgress.filterExpiringSoon', { count: String(counts.expiring_soon) }),
    },
    { key: 'signed', label: t('signerProgress.filterSigned', { count: String(counts.signed) }) },
  ];

  const bucketLabel = (bucket: SignSignerProgressBucket): string => {
    switch (bucket) {
      case 'not_opened':
        return t('signerProgress.bucketNotOpened');
      case 'opened_not_signed':
        return t('signerProgress.bucketOpenedNotSigned');
      case 'expiring_soon':
        return t('signerProgress.bucketExpiringSoon');
      case 'signed':
        return t('signerProgress.bucketSigned');
    }
  };

  return (
    <div className="space-y-3" data-testid="sign-signer-progress-panel">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div
          role="group"
          aria-label={t('signerProgress.filterGroupLabel')}
          data-testid="sign-signer-progress-filters"
          className="flex flex-wrap items-center gap-1.5"
        >
          {filterChips.map((chip) => (
            <Button
              key={chip.key}
              type="button"
              size="sm"
              variant={bucketFilter === chip.key ? 'secondary' : 'outline'}
              className="max-md:min-h-11 text-xs"
              aria-pressed={bucketFilter === chip.key}
              data-testid={`signer-progress-chip-${chip.key}`}
              onClick={() => onBucketFilterChange(chip.key)}
            >
              {chip.label}
            </Button>
          ))}
        </div>

        <div className="flex flex-wrap items-end gap-2">
          {currentUserId && onStaffFilterChange ? (
            <Button
              type="button"
              size="sm"
              variant={isMineActive ? 'secondary' : 'outline'}
              className="max-md:min-h-11 text-xs"
              aria-pressed={isMineActive}
              data-testid="signer-progress-mine-btn"
              onClick={() =>
                onStaffFilterChange(isMineActive ? SIGNER_PROGRESS_STAFF_ALL : currentUserId)
              }
            >
              {t('signerProgress.mineButton')}
            </Button>
          ) : null}

          {onStaffFilterChange ? (
            <div className="min-w-0 space-y-1 sm:w-56" data-testid="signer-progress-staff-picker">
              <Label htmlFor={staffSelectId} className="text-xs font-medium text-muted-foreground">
                {t('signerProgress.staffFilterLabel')}
              </Label>
              <NativeSelect
                id={staffSelectId}
                className="min-h-11 w-full [&_select]:min-h-11"
                value={staffFilter}
                onChange={(event) => onStaffFilterChange(event.target.value)}
                data-testid="signer-progress-staff-select"
              >
                <NativeSelectOption value={SIGNER_PROGRESS_STAFF_ALL}>
                  {t('signerProgress.staffAllOption')}
                </NativeSelectOption>
                {currentUserId && isMineActive && !hasCurrentUserOption ? (
                  <NativeSelectOption value={currentUserId}>
                    {t('signerProgress.mineButton')}
                  </NativeSelectOption>
                ) : null}
                {staffSummaries.map((summary) => (
                  <NativeSelectOption key={summary.staffKey} value={summary.staffKey}>
                    {t('signerProgress.staffOptionWithCount', {
                      name: summary.displayName,
                      count: String(summary.totalPending),
                    })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          ) : null}

          {canWriteSign && onTemplateCategoryChange ? (
            <div className="min-w-0 space-y-1 sm:w-64" data-testid="signer-progress-template-picker">
              <Label htmlFor={templateSelectId} className="text-xs font-medium text-muted-foreground">
                {t('reminderTemplates.pickerLabel')}
              </Label>
              <NativeSelect
                id={templateSelectId}
                className="min-h-11 w-full [&_select]:min-h-11"
                value={templateCategory}
                onChange={(event) =>
                  onTemplateCategoryChange(event.target.value as SignerProgressTemplateSelection)
                }
                data-testid="signer-progress-template-select"
              >
                <NativeSelectOption value="auto">{t('reminderTemplates.autoOption')}</NativeSelectOption>
                {SIGN_REMINDER_TEMPLATE_CATEGORIES.map((category) => (
                  <NativeSelectOption key={category} value={category}>
                    {t(`reminderTemplates.categories.${category}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          ) : null}
        </div>
      </div>

      {!isLoading && !isError && staffSummaries.length > 0 ? (
        <div
          role="group"
          aria-label={t('signerProgress.staffStripLabel')}
          data-testid="signer-progress-staff-strip"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 p-2"
        >
          {staffSummaries.map((summary) => {
            const isSelected = staffFilter === summary.staffKey;
            return (
              <Button
                key={summary.staffKey}
                type="button"
                size="sm"
                variant={isSelected ? 'secondary' : 'outline'}
                className="h-auto max-md:min-h-11 flex-col items-start gap-0.5 py-1.5 text-left"
                aria-pressed={isSelected}
                data-testid={`signer-progress-staff-card-${summary.staffKey}`}
                onClick={() =>
                  onStaffFilterChange?.(isSelected ? SIGNER_PROGRESS_STAFF_ALL : summary.staffKey)
                }
              >
                <span className="text-xs font-medium text-foreground">{summary.displayName}</span>
                <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                  <span>
                    {t('signerProgress.staffPendingCount', { count: String(summary.totalPending) })}
                  </span>
                  {summary.urgentCount > 0 ? (
                    <span className="font-medium text-destructive">
                      {t('signerProgress.staffUrgentCount', { count: String(summary.urgentCount) })}
                    </span>
                  ) : null}
                  <span>
                    {t('signerProgress.staffRemindableCount', {
                      count: String(summary.remindableCount),
                    })}
                  </span>
                </span>
              </Button>
            );
          })}
        </div>
      ) : null}

      {isLoading ? <TableSkeleton columns={5} rows={4} /> : null}
      {isError ? <ErrorText>{errorText ?? ''}</ErrorText> : null}

      {!isLoading && !isError && items.length === 0 ? (
        <Empty
          title={
            staffFilter !== SIGNER_PROGRESS_STAFF_ALL
              ? t('signerProgress.emptyStaffTitle')
              : bucketFilter === 'all'
                ? t('signerProgress.emptyTitle')
                : t('signerProgress.emptyBucketTitle')
          }
          hint={
            staffFilter !== SIGNER_PROGRESS_STAFF_ALL
              ? t('signerProgress.emptyStaffHint')
              : bucketFilter === 'all'
                ? t('signerProgress.emptyHint')
                : t('signerProgress.emptyBucketHint')
          }
        />
      ) : null}

      {!isLoading && !isError && items.length > 0 ? (
        <DataTable
          stacked
          head={[
            t('signerProgress.colSigner'),
            t('signerProgress.colEnvelope'),
            t('signerProgress.colStatus'),
            t('signerProgress.colChannels'),
            t('signerProgress.colAction'),
          ]}
        >
          {items.map((item) => {
            const isReminding = remindingSignerId === item.signerId;
            const isWaitingTurn = !item.autoPaused && item.signerStatus === 'waiting';
            const remindDisabled =
              !canWriteSign ||
              item.autoPaused ||
              isWaitingTurn ||
              (item.signerStatus !== 'pending' && item.signerStatus !== 'viewed') ||
              isReminding;

            return (
              <TableRow key={item.signerId} data-testid={`signer-progress-row-${item.signerId}`}>
                <TableCell data-label={t('signerProgress.colSigner')}>
                  <div className="min-w-0 space-y-0.5">
                    <div className="truncate text-sm font-medium text-foreground">{item.signerName}</div>
                    {item.signerEmail ? (
                      <div className="truncate text-xs text-muted-foreground">{item.signerEmail}</div>
                    ) : null}
                  </div>
                </TableCell>

                <TableCell data-label={t('signerProgress.colEnvelope')}>
                  <div className="min-w-0 space-y-0.5">
                    {slug ? (
                      <Link
                        to="/o/$slug/sign/envelopes/$id"
                        params={{ slug, id: item.envelopeId }}
                        className="block truncate text-sm font-medium text-foreground underline-offset-4 hover:underline"
                        data-testid={`signer-progress-envelope-link-${item.signerId}`}
                      >
                        {item.envelopeTitle}
                      </Link>
                    ) : (
                      <span className="block truncate text-sm font-medium text-foreground">
                        {item.envelopeTitle}
                      </span>
                    )}
                    <div
                      className="truncate text-xs text-muted-foreground"
                      data-testid={`signer-progress-sender-${item.signerId}`}
                    >
                      {t('signerProgress.senderLabel', {
                        name: item.createdByName?.trim() || staffFallbackLabel,
                      })}
                    </div>
                    {item.expiresAt ? (
                      <div className="text-xs text-muted-foreground tabular-nums">
                        {t('signerProgress.expiresLabel', { time: f.dateTime(item.expiresAt) })}
                      </div>
                    ) : null}
                  </div>
                </TableCell>

                <TableCell data-label={t('signerProgress.colStatus')}>
                  <div className="flex flex-col items-start gap-1">
                    <Badge
                      variant={bucketBadgeVariant(item.bucket)}
                      data-testid={`signer-progress-bucket-${item.signerId}`}
                    >
                      {bucketLabel(item.bucket)}
                    </Badge>
                    {item.autoPaused ? (
                      <Badge
                        variant="outline"
                        className="text-xs"
                        data-testid={`signer-auto-paused-${item.signerId}`}
                      >
                        {t('signerProgress.autoPausedBadge')}
                      </Badge>
                    ) : isWaitingTurn ? (
                      <span className="text-xs text-muted-foreground">
                        {t('signerProgress.waitingTurnBadge')}
                      </span>
                    ) : null}
                    {item.signedAt ? (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {t('signerProgress.signedLabel', { time: f.dateTime(item.signedAt) })}
                      </span>
                    ) : item.viewedAt ? (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {t('signerProgress.viewedLabel', { time: f.dateTime(item.viewedAt) })}
                      </span>
                    ) : null}
                    {item.lastRemindedAt ? (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {t('signerProgress.lastRemindedLabel', { time: f.dateTime(item.lastRemindedAt) })}
                      </span>
                    ) : null}
                  </div>
                </TableCell>

                <TableCell data-label={t('signerProgress.colChannels')}>
                  <div className="flex flex-wrap items-center gap-1">
                    {item.hasEmail ? (
                      <Badge variant="outline" data-testid={`signer-channel-email-${item.signerId}`}>
                        {t('signerProgress.channelEmail')}
                      </Badge>
                    ) : null}
                    {item.hasZalo ? (
                      <Badge variant="outline" data-testid={`signer-channel-zalo-${item.signerId}`}>
                        {t('signerProgress.channelZalo')}
                      </Badge>
                    ) : null}
                    {!item.hasEmail && !item.hasZalo ? (
                      <Badge variant="outline" data-testid={`signer-channel-link-${item.signerId}`}>
                        {t('signerProgress.channelLinkOnly')}
                      </Badge>
                    ) : null}
                  </div>
                </TableCell>

                <TableCell data-label={t('signerProgress.colAction')}>
                  <Button
                    type="button"
                    size="sm"
                    variant={item.autoPaused ? 'outline' : 'secondary'}
                    className="max-md:min-h-11"
                    disabled={remindDisabled}
                    data-testid={`signer-remind-btn-${item.signerId}`}
                    onClick={() => onRemind(item)}
                  >
                    {isReminding
                      ? t('signerProgress.remindingButton')
                      : t('signerProgress.remindButton')}
                  </Button>
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      ) : null}
    </div>
  );
}

export interface SignSignerProgressPanelProps {
  slug?: string | undefined;
  canWriteSign?: boolean | undefined;
}

export function SignSignerProgressPanel({ slug, canWriteSign = false }: SignSignerProgressPanelProps) {
  const t = useTranslations('sign');
  const locale: 'vi' | 'en' = useLocale().startsWith('en') ? 'en' : 'vi';
  const f = useFormat();
  const [bucketFilter, setBucketFilter] = useState<SignerProgressFilterBucket>('all');
  const [staffFilter, setStaffFilter] = useState<string>(SIGNER_PROGRESS_STAFF_ALL);
  const [templateCategory, setTemplateCategory] = useState<SignerProgressTemplateSelection>('auto');
  const [remindingSignerId, setRemindingSignerId] = useState<string | null>(null);

  const meOrpc = (
    orpc as { me?: { get?: typeof orpc.me.get } } | undefined
  )?.me?.get;

  const meQuery = useQuery(
    meOrpc
      ? {
          ...meOrpc.queryOptions(),
          enabled: Boolean(slug),
          retry: false,
        }
      : {
          queryKey: ['me', 'get', 'signer-progress-noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );
  const currentUserId = meQuery.data?.userId ?? null;

  const reminderOrpc = (
    orpc as { sign?: { reminderSettings?: typeof orpc.sign.reminderSettings } } | undefined
  )?.sign?.reminderSettings;

  const reminderSettingsQuery = useQuery(
    reminderOrpc
      ? {
          ...reminderOrpc.get.queryOptions({ input: {} }),
          enabled: Boolean(slug),
          retry: false,
        }
      : {
          queryKey: ['sign', 'reminderSettings', 'get', 'signer-progress-noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );
  const savedTemplates = reminderSettingsQuery.data?.settings?.reminderTemplates;

  const progressQuery = useQuery({
    queryKey: ['sign', 'signer-progress', slug, bucketFilter],
    queryFn: () =>
      signApi.getSignerProgress(bucketFilter === 'all' ? {} : { bucket: bucketFilter }),
    enabled: Boolean(slug),
  });

  const remindMutation = useMutation({
    mutationFn: async (item: SignSignerProgressItem) => {
      setRemindingSignerId(item.signerId);
      const options = resolveSignerProgressRemindOptions({
        templateCategory,
        savedTemplates,
        item,
        deadlineText: item.expiresAt ? f.dateTime(item.expiresAt) : null,
        locale,
      });
      if (options) {
        await signApi.remindEnvelope(item.envelopeId, item.signerId, options);
      } else {
        await signApi.remindEnvelope(item.envelopeId, item.signerId);
      }
      return item;
    },
    onSuccess: (item) => {
      toast(t('signerProgress.remindedToast', { name: item.signerName }));
      void queryClient.invalidateQueries({ queryKey: ['sign', 'signer-progress', slug] });
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
    onSettled: () => {
      setRemindingSignerId(null);
    },
  });

  return (
    <SignSignerProgressPanelView
      slug={slug}
      canWriteSign={canWriteSign}
      data={progressQuery.data}
      isLoading={progressQuery.isLoading}
      isError={progressQuery.isError}
      errorText={progressQuery.isError ? errorMessage(progressQuery.error) : undefined}
      bucketFilter={bucketFilter}
      onBucketFilterChange={setBucketFilter}
      remindingSignerId={remindingSignerId}
      onRemind={(item) => remindMutation.mutate(item)}
      templateCategory={templateCategory}
      onTemplateCategoryChange={setTemplateCategory}
      staffFilter={staffFilter}
      onStaffFilterChange={setStaffFilter}
      currentUserId={currentUserId}
    />
  );
}
