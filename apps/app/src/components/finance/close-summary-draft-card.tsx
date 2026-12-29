// SPDX-License-Identifier: AGPL-3.0-only
// Human-approved Email & Zalo Monthly Close Executive Summary Draft Card (Wave 39-3, Refs #13831).
// - Strictly draft-only for human copy/review/approval (NEVER auto-sends Email or Zalo messages).
// - Keeps internal warnings strictly separated outside the copyable client-facing draft text.
// - Respects #13707 empty-org `no_data` semantics.
// - Accessible tabs, 44px mobile tap targets, zero horizontal overflow at 375px, ZERO chat buttons.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { CloseSummaryDraftOut } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../../lib/api.ts';
import { copyText } from '../../lib/document-request-link.ts';
import { shortSha256 } from '../../lib/month-end-hub.ts';
import { CardSkeleton, LoadError } from '../ui.tsx';

export interface CloseSummaryDraftCardContentProps {
  draft: CloseSummaryDraftOut;
  channel?: 'email' | 'zalo' | undefined;
  onChannelChange?: ((next: 'email' | 'zalo') => void) | undefined;
  copyNotice?: string | null | undefined;
  copyOk?: boolean | undefined;
  onCopy?: ((kind: 'email_subject' | 'email_body' | 'zalo', text: string) => void) | undefined;
  className?: string | undefined;
}

export function CloseSummaryDraftCardContent({
  draft,
  channel = 'email',
  onChannelChange,
  copyNotice = null,
  copyOk = true,
  onCopy,
  className,
}: CloseSummaryDraftCardContentProps) {
  const t = useTranslations('financeCloseSummaryDraft');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const headingId = useId();

  const emailSubject = locale === 'en' ? draft.emailSubjectEn : draft.emailSubjectVi;
  const emailBody = locale === 'en' ? draft.emailBodyEn : draft.emailBodyVi;
  const zaloMessage = locale === 'en' ? draft.zaloMessageEn : draft.zaloMessageVi;
  const internalWarnings = locale === 'en' ? draft.internalWarningsEn : draft.internalWarningsVi;
  const reviewNotice = locale === 'en' ? draft.humanReviewNoticeEn : draft.humanReviewNoticeVi;

  return (
    <article
      aria-labelledby={headingId}
      className={cn('min-w-0', className)}
      data-testid="close-summary-draft-card"
    >
      <Card padding="md" className="min-w-0 space-y-4 sm:p-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={headingId} className="text-base font-semibold text-foreground">
                {t('title')}
              </h2>
              <Badge variant="warning" data-testid="close-summary-draft-badge">
                {t('draftBadge')}
              </Badge>
              <Badge variant={draft.dataCompleteness === 'no_data' ? 'secondary' : draft.dataCompleteness === 'partial' ? 'warning' : 'success'}>
                {t(`completeness.${draft.dataCompleteness}`)}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">{t('subtitle', { period: draft.period })}</p>
          </div>
          <span className="font-mono text-xs text-muted-foreground">
            {t('hashLabel', { sha: shortSha256(draft.draftSha256) })}
          </span>
        </header>

        <div
          className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
          role="note"
          data-testid="close-summary-no-autosend-notice"
        >
          {reviewNotice}
        </div>

        <div role="status" aria-live="polite" className="sr-only">
          {copyNotice ?? ''}
        </div>

        {internalWarnings.length > 0 && (
          <section
            aria-label={t('internalWarningsTitle')}
            className="space-y-1 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-foreground"
            data-testid="close-summary-internal-warnings"
          >
            <p className="font-medium text-destructive">{t('internalWarningsTitle')}</p>
            <ul className="list-disc space-y-1 pl-4">
              {internalWarnings.map((warning, idx) => (
                <li key={`${idx}-${warning}`} className="break-words">{warning}</li>
              ))}
            </ul>
          </section>
        )}

        <Tabs
          value={channel}
          onValueChange={(next) => {
            if (next === 'email' || next === 'zalo') onChannelChange?.(next);
          }}
          className="space-y-3"
        >
          <TabsList className="h-auto w-full justify-start sm:w-auto" aria-label={t('channelTabsLabel')}>
            <TabsTrigger value="email" className="min-h-11 px-4" data-testid="close-summary-tab-email">
              {t('tabs.email')}
            </TabsTrigger>
            <TabsTrigger value="zalo" className="min-h-11 px-4" data-testid="close-summary-tab-zalo">
              {t('tabs.zalo')}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="email" className="space-y-3" data-testid="close-summary-panel-email">
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">{t('email.subjectLabel')}</span>
                {onCopy && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onCopy('email_subject', emailSubject)}
                    data-testid="close-summary-copy-subject"
                  >
                    {t('copy.subject')}
                  </Button>
                )}
              </div>
              <p className="break-words text-sm font-medium text-foreground">{emailSubject}</p>
            </div>

            <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">{t('email.bodyLabel')}</span>
                {onCopy && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onCopy('email_body', emailBody)}
                    data-testid="close-summary-copy-email-body"
                  >
                    {t('copy.emailBody')}
                  </Button>
                )}
              </div>
              <pre className="max-h-80 overflow-x-auto whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground">
                {emailBody}
              </pre>
            </div>
          </TabsContent>

          <TabsContent value="zalo" className="space-y-3" data-testid="close-summary-panel-zalo">
            <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">{t('zalo.messageLabel')}</span>
                {onCopy && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onCopy('zalo', zaloMessage)}
                    data-testid="close-summary-copy-zalo"
                  >
                    {t('copy.zalo')}
                  </Button>
                )}
              </div>
              <pre className="max-h-80 overflow-x-auto whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground">
                {zaloMessage}
              </pre>
            </div>
          </TabsContent>
        </Tabs>

        {copyNotice && (
          <p
            className={cn('text-xs font-medium', copyOk ? 'text-success' : 'text-destructive')}
            data-testid="close-summary-copy-feedback"
          >
            {copyNotice}
          </p>
        )}
      </Card>
    </article>
  );
}

export function CloseSummaryDraftCard({
  period,
  legalEntityId,
  ready = true,
  className,
}: {
  period: string;
  legalEntityId?: string | undefined;
  ready?: boolean;
  className?: string;
}) {
  const t = useTranslations('financeCloseSummaryDraft');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [channel, setChannel] = useState<'email' | 'zalo'>('email');
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [copyOk, setCopyOk] = useState(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const query = useQuery<CloseSummaryDraftOut>({
    ...orpc.financeCloseIntelligence.closeSummaryDraft.queryOptions({
      input: {
        period,
        ...(legalEntityId ? { legalEntityId } : {}),
        lang: locale,
      },
    }),
    enabled: ready,
  });

  if (query.isError) {
    return (
      <LoadError
        error={query.error}
        refetch={() => void query.refetch()}
        isFetching={query.isFetching}
      />
    );
  }

  if (!query.data) {
    return <CardSkeleton className={cn('min-h-40', className)} />;
  }

  const handleCopy = async (_kind: 'email_subject' | 'email_body' | 'zalo', text: string) => {
    const ok = await copyText(text);
    setCopyOk(ok);
    setCopyNotice(ok ? t('copy.success') : t('copy.failed'));
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopyNotice(null), 2500);
  };

  return (
    <CloseSummaryDraftCardContent
      draft={query.data}
      channel={channel}
      onChannelChange={setChannel}
      copyNotice={copyNotice}
      copyOk={copyOk}
      onCopy={(kind, text) => void handleCopy(kind, text)}
      {...(className !== undefined ? { className } : {})}
    />
  );
}
