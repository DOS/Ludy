// SPDX-License-Identifier: AGPL-3.0-only
// Wave 45A (Slice 144, #12609): 1-Click Renewal ('Gia han') & Addendum ('Tao phu luc') quick actions
// from the eSign Renewal Calendar and Renewal Radar rows.
// Pre-fills original parties, contract reference, and suggested new term dates cleanly.
// Works 100% with AI off; optional Vy renewal summary / clause drafting runs through the existing
// AI budget meter inside AddendumComposer and FollowupEnvelopeDialog.
import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useMemo, type MouseEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type SignContractCurrency,
  type SignObligationRenewalListItem,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { signApi } from '../../lib/sign-api.ts';
import {
  computeSmartRenewalDates,
  formatDecimalMoneyDisplay,
  isIsoDateString,
  type RenewalDurationMonths,
} from '../../lib/sign-renewal-helpers.ts';
import type { AddendumSignerSummary } from './addendum-composer.tsx';

const AddendumComposer = lazy(() =>
  import('./addendum-composer.tsx').then((m) => ({ default: m.AddendumComposer })),
);

export type RenewalQuickActionKind = 'renew' | 'addendum';

export interface RenewalQuickActionContext {
  parentEnvelopeId: string;
  parentTitle: string;
  completedAt: string | null;
  certificateCode: string | null;
  counterpartyName: string | null;
  parentEffectiveDate: string | null;
  parentExpiryDate: string | null;
  suggestedEffectiveDate: string;
  suggestedNewExpiryDate: string;
  contractValue: string | null;
  currency: SignContractCurrency;
  parentSigners: readonly AddendumSignerSummary[];
  daysUntilExpiry: number | null;
  autoRenew: boolean;
  superseded: boolean;
}

export function extractRenewalParentSigners(
  entry: SignObligationRenewalListItem,
): AddendumSignerSummary[] {
  const recipients = entry.envelope.recipients ?? [];
  const fromRecipients: AddendumSignerSummary[] = [];
  for (const recipient of recipients) {
    const name = recipient.displayName.trim();
    if (!name) continue;
    fromRecipients.push({
      name,
      signerRole: recipient.signerRole,
    });
  }
  if (fromRecipients.length > 0) {
    return fromRecipients;
  }
  const counterparty = entry.obligation.counterpartyName?.trim() ?? '';
  if (counterparty) {
    return [{ name: counterparty }];
  }
  return [];
}

export function buildRenewalQuickActionContext(
  entry: SignObligationRenewalListItem,
  options?: {
    todayIso?: string | undefined;
    durationMonths?: RenewalDurationMonths | undefined;
  },
): RenewalQuickActionContext {
  const todayIso =
    options?.todayIso && isIsoDateString(options.todayIso) ? options.todayIso : vietnamToday();
  const durationMonths = options?.durationMonths ?? 12;
  const smartDates = computeSmartRenewalDates({
    parentExpiryDate: entry.obligation.expiryDate,
    todayIso,
    relationshipKind: 'renewal',
    durationMonths,
  });
  const currency: SignContractCurrency =
    entry.obligation.currency.trim().toUpperCase() === 'USD' ? 'USD' : 'VND';
  const contractValue = entry.obligation.contractValue?.trim() || null;

  return {
    parentEnvelopeId: entry.envelope.id,
    parentTitle: entry.envelope.title,
    completedAt: entry.envelope.completedAt ?? null,
    certificateCode: entry.envelope.certificateCode ?? null,
    counterpartyName: entry.obligation.counterpartyName?.trim() || null,
    parentEffectiveDate: entry.obligation.effectiveDate ?? null,
    parentExpiryDate: entry.obligation.expiryDate ?? null,
    suggestedEffectiveDate: smartDates.effectiveDate,
    suggestedNewExpiryDate: smartDates.newExpiryDate,
    contractValue,
    currency,
    parentSigners: extractRenewalParentSigners(entry),
    daysUntilExpiry: entry.daysUntilExpiry,
    autoRenew: entry.obligation.autoRenew,
    superseded: Boolean(entry.obligation.supersededAt || entry.obligation.supersededByEnvelopeId),
  };
}

export function buildRenewalQuickSummaryNote(
  context: RenewalQuickActionContext,
  kind: RenewalQuickActionKind,
  locale: 'vi' | 'en',
): string {
  const parts: string[] = [];
  if (locale === 'en') {
    parts.push(
      kind === 'renew'
        ? `Renew contract "${context.parentTitle}" from ${context.suggestedEffectiveDate} to ${context.suggestedNewExpiryDate}.`
        : `Renewal addendum for contract "${context.parentTitle}" (effective ${context.suggestedEffectiveDate} to ${context.suggestedNewExpiryDate}).`,
    );
    if (context.certificateCode) {
      parts.push(`Original certificate: ${context.certificateCode}.`);
    }
    const parties = context.parentSigners
      .map((signer) => signer.name.trim())
      .filter((name) => name.length > 0);
    if (parties.length > 0) {
      parts.push(`Original parties: ${parties.join(', ')}.`);
    }
    const moneyDisplay = formatDecimalMoneyDisplay(context.contractValue, context.currency);
    if (moneyDisplay) {
      parts.push(`Reference value: ${moneyDisplay}.`);
    }
    return parts.join(' ').slice(0, 1000);
  }

  parts.push(
    kind === 'renew'
      ? `Gia hạn hợp đồng "${context.parentTitle}" từ ${context.suggestedEffectiveDate} đến ${context.suggestedNewExpiryDate}.`
      : `Phụ lục gia hạn cho hợp đồng "${context.parentTitle}" (hiệu lực ${context.suggestedEffectiveDate} đến ${context.suggestedNewExpiryDate}).`,
  );
  if (context.certificateCode) {
    parts.push(`Mã chứng thư gốc: ${context.certificateCode}.`);
  }
  const parties = context.parentSigners
    .map((signer) => signer.name.trim())
    .filter((name) => name.length > 0);
  if (parties.length > 0) {
    parts.push(`Các bên gốc: ${parties.join(', ')}.`);
  }
  const moneyDisplay = formatDecimalMoneyDisplay(context.contractValue, context.currency);
  if (moneyDisplay) {
    parts.push(`Giá trị tham chiếu: ${moneyDisplay}.`);
  }
  return parts.join(' ').slice(0, 1000);
}

export interface RenewalQuickActionsProps {
  entry: SignObligationRenewalListItem;
  onRenew?: ((entry: SignObligationRenewalListItem) => void) | undefined;
  onAddendum?: ((entry: SignObligationRenewalListItem) => void) | undefined;
  renewTestId?: string | undefined;
  addendumTestId?: string | undefined;
}

export function RenewalQuickActions({
  entry,
  onRenew,
  onAddendum,
  renewTestId,
  addendumTestId,
}: RenewalQuickActionsProps) {
  const t = useTranslations('sign.renewalQuickActions');

  if (!onRenew && !onAddendum) {
    return null;
  }

  const title = entry.envelope.title;
  const envelopeId = entry.envelope.id;

  const handleRenewClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onRenew?.(entry);
  };

  const handleAddendumClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onAddendum?.(entry);
  };

  return (
    <div
      role="group"
      aria-label={t('groupAriaLabel', { title })}
      data-testid={`sign-renewal-quick-actions-${envelopeId}`}
      className="flex flex-wrap items-center gap-1.5"
    >
      {onRenew ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 text-xs"
          aria-label={t('renewAriaLabel', { title })}
          data-testid={renewTestId ?? `sign-renewal-quick-renew-${envelopeId}`}
          onClick={handleRenewClick}
        >
          {t('renewButton')}
        </Button>
      ) : null}
      {onAddendum ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 text-xs"
          aria-label={t('addendumAriaLabel', { title })}
          data-testid={addendumTestId ?? `sign-renewal-quick-addendum-${envelopeId}`}
          onClick={handleAddendumClick}
        >
          {t('addendumButton')}
        </Button>
      ) : null}
    </div>
  );
}

export interface RenewalAddendumHostProps {
  slug?: string | undefined;
  entry: SignObligationRenewalListItem | null;
  onClose: () => void;
  onCreated: (envelopeId: string) => void;
}

export function RenewalAddendumHost({
  slug,
  entry,
  onClose,
  onCreated,
}: RenewalAddendumHostProps) {
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const parentEnvelopeId = entry?.envelope.id ?? '';

  const context = useMemo(
    () => (entry ? buildRenewalQuickActionContext(entry) : null),
    [entry],
  );

  const detailQuery = useQuery({
    queryKey: ['sign', 'envelope', slug ?? '', parentEnvelopeId],
    queryFn: () => signApi.getEnvelope(parentEnvelopeId),
    enabled: Boolean(entry && parentEnvelopeId),
    retry: false,
  });

  const resolvedSigners = useMemo<readonly AddendumSignerSummary[]>(() => {
    const rawSigners = detailQuery.data?.signers;
    if (Array.isArray(rawSigners) && rawSigners.length > 0) {
      return rawSigners.map((signer) => ({
        id: signer.id,
        name: signer.name,
        email: signer.email,
        roleLabel: signer.roleLabel,
        signerRole: signer.signerRole,
      }));
    }
    return context?.parentSigners ?? [];
  }, [detailQuery.data, context]);

  const defaultCoverMessage = useMemo(
    () => (context ? buildRenewalQuickSummaryNote(context, 'addendum', locale) : ''),
    [context, locale],
  );

  if (!entry || !context) {
    return null;
  }

  const detailEnvelope = detailQuery.data?.envelope;

  return (
    <Suspense fallback={null}>
      <AddendumComposer
        key={context.parentEnvelopeId}
        open
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        parentEnvelopeId={context.parentEnvelopeId}
        parentTitle={context.parentTitle}
        completedAt={detailEnvelope?.completedAt ?? context.completedAt}
        certificateCode={detailEnvelope?.certificateCode ?? context.certificateCode}
        sealedSha256={detailEnvelope?.sealedSha256 ?? null}
        sourceSha256={detailEnvelope?.sourceSha256 ?? null}
        parentSigners={resolvedSigners}
        defaultPreset="term_extension"
        defaultEffectiveDate={context.suggestedEffectiveDate}
        defaultNewExpiryDate={context.suggestedNewExpiryDate}
        defaultContractValue={context.contractValue}
        defaultCurrency={context.currency}
        defaultCoverMessage={defaultCoverMessage}
        onCreated={onCreated}
      />
    </Suspense>
  );
}
