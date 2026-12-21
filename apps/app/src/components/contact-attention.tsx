// SPDX-License-Identifier: AGPL-3.0-only
// SG1 "Can chu y" (attention) card on the contact panel (#4993, docs/plan/crm.md 10.3).
// Shows up to 10 customer activity signals (newest first) with deep links, per-member "Da xem"
// dismissal (editors only), and optional Dy follow-up draft trigger (hidden when AI is off).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { FollowupDraftInput, PartyAttentionItem, PartyAttentionMarkSeen, PartyAttentionSeenKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { FollowupDraftAction } from './followup-draft.tsx';
import { DyActionBundleSection } from './dy-action-bundle-card.tsx';
import { Empty, ErrorText, RowsSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';

function followupInputFor(item: PartyAttentionItem): FollowupDraftInput | null {
  if (item.kind === 'quote_viewed' && item.quoteId) return { reason: 'quote_viewed', quoteId: item.quoteId };
  if (item.kind === 'customer_replied' && item.conversationId) {
    return { reason: 'customer_replied', partyId: item.partyId, conversationId: item.conversationId };
  }
  if ((item.kind === 'quote_expiring' || item.kind === 'quote_unanswered') && item.nextStepId) {
    return { nextStepId: item.nextStepId };
  }
  if (item.kind === 'customer_bounced') {
    return {
      reason: 'customer_bounced',
      partyId: item.partyId,
      ...(item.dealId ? { dealId: item.dealId } : {}),
    };
  }
  if (item.kind === 'mst_status_changed') {
    return {
      reason: 'mst_status_changed',
      partyId: item.partyId,
      ...(item.dealId ? { dealId: item.dealId } : {}),
    };
  }
  return null;
}

export interface ContactAttentionViewProps {
  items: readonly PartyAttentionItem[];
  isLoading: boolean;
  error: unknown;
  canEdit: boolean;
  aiEnabled: boolean;
  slug: string;
  pendingKey: string | null;
  markError: unknown;
  onMarkSeen: (input: PartyAttentionMarkSeen) => void;
}

export function ContactAttentionView({
  items,
  isLoading,
  error,
  canEdit,
  aiEnabled,
  slug,
  pendingKey,
  markError,
  onMarkSeen,
}: ContactAttentionViewProps) {
  const t = useTranslations('contacts.attention');
  const tShield = useTranslations('contacts.enrichment.shield');
  const f = useFormat();
  const headingId = useId();
  const linkClass =
    'inline-flex min-h-6 items-center text-sm font-medium text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 max-md:min-h-11 max-md:px-1';

  return (
    <section
      aria-labelledby={headingId}
      className="space-y-2"
      data-testid="contact-attention"
    >
      <div className="flex items-center gap-2">
        <h2 id={headingId} className="text-sm font-semibold text-foreground">
          {t('title')}
        </h2>
        {items.length > 0 && (
          <Badge variant="secondary" className="tabular-nums">
            {items.length}
          </Badge>
        )}
      </div>
      {isLoading && <RowsSkeleton rows={2} />}
      {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
      {markError ? <ErrorText>{errorMessage(markError)}</ErrorText> : null}
      {!isLoading && !error && items.length === 0 && (
        <div data-testid="contact-attention-empty">
          <Empty compact title={t('empty')} />
        </div>
      )}
      {items.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border bg-card">
          {items.map((item) => {
            const key = `${item.kind}:${item.targetId}`;
            const isPending = pendingKey === key;
            const kindLabel = t(`kind.${item.kind}`);
            const formattedDate = f.dateTime(item.eventAt);
            const draftInput = followupInputFor(item);
            const markSeenKind: PartyAttentionSeenKind | null =
              item.kind === 'mst_status_changed' || item.kind === 'customer_bounced' ? null : item.kind;
            const isHygieneShield = markSeenKind === null;
            return (
              <li
                key={key}
                data-dismissing={isPending ? 'true' : undefined}
                aria-busy={isPending || undefined}
                className={cn(
                  'flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-2.5 py-1.5 text-sm motion-safe:transition-[opacity,transform] motion-safe:duration-150',
                  isPending && 'pointer-events-none opacity-40 motion-safe:scale-[0.98]',
                )}
                data-testid="contact-attention-item"
                data-kind={item.kind}
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className={`size-2 shrink-0 rounded-full ${isHygieneShield ? 'bg-destructive' : 'bg-warning'}`} aria-hidden="true" />
                  <span className="font-medium text-foreground">{kindLabel}</span>
                  <time dateTime={item.eventAt} className="text-xs text-muted-foreground tabular-nums">
                    {formattedDate}
                  </time>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {item.kind === 'customer_replied' && item.conversationId ? (
                    <Link
                      to="/$slug/social/inbox"
                      params={{ slug }}
                      search={{ c: item.conversationId }}
                      className={linkClass}
                      data-testid="attention-link"
                    >
                      {t('linkConversation')}
                    </Link>
                  ) : item.dealId && item.quoteId ? (
                    <Link
                      to="/$slug/deals"
                      params={{ slug }}
                      search={{ deal: item.dealId, quote: item.quoteId }}
                      className={linkClass}
                      data-testid="attention-link"
                    >
                      {t('linkQuote')}
                    </Link>
                  ) : item.dealId ? (
                    <Link
                      to="/$slug/deals"
                      params={{ slug }}
                      search={{ deal: item.dealId }}
                      className={linkClass}
                      data-testid="attention-link"
                    >
                      {t('linkDeal')}
                    </Link>
                  ) : null}
                  {canEdit && markSeenKind !== null && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11 max-md:min-w-11"
                      disabled={pendingKey !== null}
                      loading={isPending}
                      aria-label={t('markSeenOf', { kind: kindLabel, date: formattedDate })}
                      onClick={() =>
                        onMarkSeen({
                          partyId: item.partyId,
                          kind: markSeenKind,
                          targetId: item.targetId,
                          eventAt: item.eventAt,
                        })
                      }
                      data-testid="attention-mark-seen"
                    >
                      {t('markSeen')}
                    </Button>
                  )}
                  {canEdit && aiEnabled && draftInput !== null && (
                    <FollowupDraftAction
                      input={draftInput}
                      label={kindLabel}
                      buttonLabel={isHygieneShield ? tShield('askMessage') : t('suggestNextStep')}
                      buttonAriaLabel={
                        isHygieneShield
                          ? tShield('askMessageOf', { name: kindLabel })
                          : t('suggestNextStepOf', { kind: kindLabel })
                      }
                    />
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// After an item is marked seen: the contact's own card, and Home's contact attention block (#5264), which shows the same item, so going back to Home shows it
// gone instead of waiting out its staleTime.
export function invalidateAfterSeen(partyId: string): Promise<unknown> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.attention.queryKey({ input: { partyId } }) }),
    queryClient.invalidateQueries({ queryKey: orpc.today.contactAttention.key() }),
  ]);
}

export function ContactAttention({ partyId, canEdit }: { partyId: string; canEdit: boolean }) {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const aiEnabled = getConfig().aiEnabled === true;
  const query = useQuery(orpc.crm.contacts.attention.queryOptions({ input: { partyId } }));
  const markSeen = useMutation(
    orpc.crm.contacts.markAttentionSeen.mutationOptions({
      onMutate: (variables) => {
        setPendingKey(`${variables.kind}:${variables.targetId}`);
      },
      onSuccess: async (_data, variables) => {
        const key = `${variables.kind}:${variables.targetId}`;
        const attentionKey = orpc.crm.contacts.attention.queryKey({ input: { partyId: variables.partyId } });
        await queryClient.cancelQueries({ queryKey: attentionKey });
        const previous = queryClient.getQueryData<{ items: PartyAttentionItem[] }>(attentionKey);
        if (previous) {
          queryClient.setQueryData<{ items: PartyAttentionItem[] }>(attentionKey, {
            ...previous,
            items: previous.items.filter((item) => `${item.kind}:${item.targetId}` !== key),
          });
        }
      },
      onSettled: (_data, _error, variables) => {
        setPendingKey(null);
        void invalidateAfterSeen(variables.partyId);
      },
    }),
  );

  return (
    <div className="space-y-3">
      <DyActionBundleSection partyId={partyId} canEdit={canEdit} compact />
      <ContactAttentionView
        items={query.data?.items ?? []}
        isLoading={query.isPending}
        error={query.error}
        canEdit={canEdit}
        aiEnabled={aiEnabled}
        slug={slug ?? ''}
        pendingKey={pendingKey}
        markError={markSeen.error}
        onMarkSeen={(input) => markSeen.mutate(input)}
      />
    </div>
  );
}
