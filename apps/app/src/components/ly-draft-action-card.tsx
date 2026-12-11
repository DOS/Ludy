// SPDX-License-Identifier: AGPL-3.0-only
// Draft Action Card inside the Ly Finance Copilot drawer (Wave 68a, #8065).
// Shows structured pre-filled fields (<MoneyText> for amounts), explicit human-review notice,
// and a 1-click button navigating to the target Finance screen without executing any write.
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import type { LyActionDraftContract } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { saveLyVoucherPrefill } from '../lib/ly-action-prefill.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { MoneyText } from './ui.tsx';

export interface LyDraftActionCardProps {
  readonly slug: string;
  readonly draft: LyActionDraftContract;
  readonly onDismiss: () => void;
  readonly onNavigate?: (() => void) | undefined;
}

export function LyDraftActionCard({
  slug,
  draft,
  onDismiss,
  onNavigate,
}: LyDraftActionCardProps) {
  const t = useTranslations('lyOps');
  const locale = useLocale();
  const f = useFormat();
  const isEn = locale.startsWith('en');
  const summary = isEn ? draft.summaryEn : draft.summaryVi;
  const { prefill } = draft;
  const ctaClass = cn(buttonVariants({ size: 'sm' }), PHONE_TARGET);

  const handleVoucherClick = () => {
    saveLyVoucherPrefill(slug, draft, t('draftAction.reviewNotice'));
    onNavigate?.();
  };

  const renderPrimaryLink = () => {
    switch (draft.intent) {
      case 'prefill_cash_voucher':
        return (
          <Link
            to="/o/$slug/vouchers"
            params={{ slug }}
            search={prefill.voucherType ? { type: prefill.voucherType } : {}}
            onClick={handleVoucherClick}
            className={ctaClass}
            data-testid="ly-draft-action-open"
          >
            {t('draftAction.openPrefilledForm')}
          </Link>
        );
      case 'prefill_payment_reminder':
        return (
          <Link
            to="/o/$slug/payment-reminders"
            params={{ slug }}
            onClick={onNavigate}
            className={ctaClass}
            data-testid="ly-draft-action-open"
          >
            {t('draftAction.openPrefilledForm')}
          </Link>
        );
      case 'open_vat_report':
        return (
          <Link
            to="/o/$slug/vat"
            params={{ slug }}
            search={prefill.period ? { period: prefill.period } : {}}
            onClick={onNavigate}
            className={ctaClass}
            data-testid="ly-draft-action-open"
          >
            {t('draftAction.openTargetScreen')}
          </Link>
        );
      case 'open_month_end_hub':
        return (
          <Link
            to="/o/$slug/accounting/month-end"
            params={{ slug }}
            onClick={onNavigate}
            className={ctaClass}
            data-testid="ly-draft-action-open"
          >
            {t('draftAction.openTargetScreen')}
          </Link>
        );
      case 'open_expense_budgets':
        return (
          <Link
            to="/o/$slug/budgets"
            params={{ slug }}
            onClick={onNavigate}
            className={ctaClass}
            data-testid="ly-draft-action-open"
          >
            {t('draftAction.openTargetScreen')}
          </Link>
        );
      case 'open_intake_dropzone':
        return (
          <Link
            to="/o/$slug/intake"
            params={{ slug }}
            onClick={onNavigate}
            className={ctaClass}
            data-testid="ly-draft-action-open"
          >
            {t('draftAction.openTargetScreen')}
          </Link>
        );
    }
  };

  return (
    <ProposalSurface
      proposed
      className="space-y-2.5 p-3.5"
      data-testid={`ly-draft-action-card-${draft.intent}`}
      data-source={draft.source}
    >
      <CoworkerAttribution
        coworker="finance"
        tag={draft.source === 'ai' ? 'ai' : null}
        badgeLabel={t('draftAction.badge')}
        badgeVariant="proposal"
      />

      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{t(`draftAction.intents.${draft.intent}`)}</p>
        <p className="text-xs text-muted-foreground">{summary}</p>
      </div>

      <dl className="space-y-1.5 rounded-lg border border-border bg-muted/40 p-2.5 text-xs">
        {prefill.voucherType && (
          <div className="flex items-center justify-between gap-2">
            <dt className="text-muted-foreground">{t('draftAction.fields.voucherType')}</dt>
            <dd>
              <Badge variant="outline" className="text-xs font-normal">
                {t(`draftAction.voucherTypes.${prefill.voucherType}`)}
              </Badge>
            </dd>
          </div>
        )}
        {prefill.amount && (
          <div className="flex items-center justify-between gap-2">
            <dt className="text-muted-foreground">{t('draftAction.fields.amount')}</dt>
            <dd className="font-semibold text-foreground">
              <MoneyText>{f.money(prefill.amount)}</MoneyText>
            </dd>
          </div>
        )}
        {(prefill.partyName || prefill.partyQuery) && (
          <div className="flex items-center justify-between gap-2">
            <dt className="text-muted-foreground">{t('draftAction.fields.party')}</dt>
            <dd className="truncate font-medium text-foreground">{prefill.partyName ?? prefill.partyQuery}</dd>
          </div>
        )}
        {prefill.memo && (
          <div className="flex items-start justify-between gap-2">
            <dt className="shrink-0 text-muted-foreground">{t('draftAction.fields.memo')}</dt>
            <dd className="text-right text-foreground">{prefill.memo}</dd>
          </div>
        )}
        {prefill.period && (
          <div className="flex items-center justify-between gap-2">
            <dt className="text-muted-foreground">{t('draftAction.fields.period')}</dt>
            <dd className="font-mono text-foreground">{prefill.period}</dd>
          </div>
        )}
        {prefill.month && (
          <div className="flex items-center justify-between gap-2">
            <dt className="text-muted-foreground">{t('draftAction.fields.month')}</dt>
            <dd className="font-mono text-foreground">{prefill.month}</dd>
          </div>
        )}
        {prefill.date && (
          <div className="flex items-center justify-between gap-2">
            <dt className="text-muted-foreground">{t('draftAction.fields.date')}</dt>
            <dd className="font-mono text-foreground">{prefill.date}</dd>
          </div>
        )}
      </dl>

      <p className="text-xs text-subtle-foreground" data-testid="ly-draft-action-review-note">
        {t('draftAction.reviewNotice')}
      </p>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {renderPrimaryLink()}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={PHONE_TARGET}
          onClick={onDismiss}
          data-testid="ly-draft-action-dismiss"
        >
          {t('actionDismiss')}
        </Button>
      </div>
    </ProposalSurface>
  );
}
