// SPDX-License-Identifier: AGPL-3.0-only
// Digital Gift Cards and Prepaid Store Credit Wallets VND workspace (/$slug/gift-cards, #12629, Wave H3).
// - Works 100% with AI off and zero setup: 1-click VND issuance (preset 500k / 1M / 2M or custom),
//   partial/full redemption, voiding (owner/admin), append-only ledger inspection, and fragment-only public
//   balance link sharing (/-/gift#<token>).
// - Optional AI coworkers (human approves all sends and publishes; ZERO coworker chat drawers or "Hoi Dy"/"Hoi Uy"):
//   - Dy drafts R2 expiry reminders grounded on exact remaining balance and expiry date (deterministic fallback when AI off).
//   - Uy drafts Vietnamese seasonal gift-card promo copy (Tet, 8/3, 20/10, birthday, general; deterministic fallback when AI off).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  GIFT_CARD_CODE_PREFIX_PATTERN,
  GIFT_CARD_LIST_FILTERS,
  GIFT_CARD_MAX_VALIDITY_DAYS,
  GIFT_CARD_NOTE_MAX,
  GIFT_CARD_PRESET_AMOUNTS_VND,
  GIFT_CARD_PROMO_OCCASIONS,
  GIFT_CARD_RECIPIENT_LABEL_MAX,
  GIFT_CARD_VOID_REASON_MAX,
  type GiftCardExpiryDraftResult,
  type GiftCardKind,
  type GiftCardListFilter,
  type GiftCardPromoDraftResult,
  type GiftCardPromoOccasion,
  type GiftCardView,
  type PartyChoice,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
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
import { NativeSelect } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';
import { PartyPicker } from '../components/deal-form.tsx';
import { CodeText, DataTable, Empty, ErrorText, Field, LoadError, MoneyText, PageHeader, ScreenTitle, TableSkeleton } from '../components/ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDate, formatDateTime, formatMoney } from '../lib/format.ts';
import { parseMoneyInput } from '../lib/money-input.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function statusBadgeVariant(status: GiftCardView['effectiveStatus']): 'success' | 'warning' | 'destructive' | 'outline' {
  if (status === 'active') return 'success';
  if (status === 'depleted') return 'warning';
  if (status === 'voided') return 'destructive';
  return 'outline';
}

function invalidateGiftCards(): void {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.giftCards.key() });
}

export function GiftCardsPage() {
  const { slug } = useParams({ from: '/$slug/gift-cards' });
  const t = useTranslations('giftCards');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const role = orgQuery.data?.role ?? 'viewer';
  const canEdit = role === 'owner' || role === 'admin' || role === 'member';
  const canManage = role === 'owner' || role === 'admin';

  const [kindFilter, setKindFilter] = useState<'all' | GiftCardKind>('all');
  const [statusFilter, setStatusFilter] = useState<GiftCardListFilter>('all');
  const [search, setSearch] = useState('');

  // In-memory public links created in this session (never persisted to localStorage).
  const [sessionLinks, setSessionLinks] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState<string | null>(null);

  // Issue dialog state.
  const [issueOpen, setIssueOpen] = useState(false);
  const [issueKind, setIssueKind] = useState<GiftCardKind>('gift_card');
  const [issueAmount, setIssueAmount] = useState<string>(GIFT_CARD_PRESET_AMOUNTS_VND[0]);
  const [issueCode, setIssueCode] = useState('');
  const [issueParty, setIssueParty] = useState<PartyChoice | null>(null);
  const [issueRecipientLabel, setIssueRecipientLabel] = useState('');
  const [issueValidityDays, setIssueValidityDays] = useState('365');
  const [issueNote, setIssueNote] = useState('');
  const [issueCreateLink, setIssueCreateLink] = useState(true);
  const [issueError, setIssueError] = useState<string | null>(null);
  const [issuedShareUrl, setIssuedShareUrl] = useState<string | null>(null);
  const [issuedCardForLinkRetry, setIssuedCardForLinkRetry] = useState<{ id: string; code: string } | null>(null);
  const [issuedLinkError, setIssuedLinkError] = useState<string | null>(null);

  // Redeem dialog state.
  const [redeemCard, setRedeemCard] = useState<GiftCardView | null>(null);
  const [redeemAmount, setRedeemAmount] = useState('');
  const [redeemNote, setRedeemNote] = useState('');
  const [redeemError, setRedeemError] = useState<string | null>(null);

  // Ledger dialog state.
  const [ledgerCard, setLedgerCard] = useState<GiftCardView | null>(null);

  // Void dialog state.
  const [voidCard, setVoidCard] = useState<GiftCardView | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [voidError, setVoidError] = useState<string | null>(null);

  // Dy expiry reminder dialog state.
  const [remindCard, setRemindCard] = useState<GiftCardView | null>(null);
  const [remindDraft, setRemindDraft] = useState<GiftCardExpiryDraftResult | null>(null);
  const [remindSubject, setRemindSubject] = useState('');
  const [remindBody, setRemindBody] = useState('');
  const [remindError, setRemindError] = useState<string | null>(null);

  // Uy seasonal promo copy dialog state.
  const [promoOpen, setPromoOpen] = useState(false);
  const [promoOccasion, setPromoOccasion] = useState<GiftCardPromoOccasion>('tet');
  const [promoNote, setPromoNote] = useState('');
  const [promoDraft, setPromoDraft] = useState<GiftCardPromoDraftResult | null>(null);
  const [promoError, setPromoError] = useState<string | null>(null);

  const listQuery = useQuery(
    orpc.crm.giftCards.list.queryOptions({
      input: {
        ...(kindFilter !== 'all' ? { kind: kindFilter } : {}),
        filter: statusFilter,
        ...(search.trim() !== '' ? { search: search.trim() } : {}),
      },
    }),
  );

  const ledgerQuery = useQuery({
    ...orpc.crm.giftCards.ledgerList.queryOptions({
      input: { giftCardId: ledgerCard?.id ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: ledgerCard !== null,
  });

  const issueMutation = useMutation({
    mutationFn: async () => {
      const parsedAmount = parseMoneyInput(issueAmount);
      if (!parsedAmount) throw new Error(t('validation.amountInvalid'));
      if (issueKind === 'store_credit' && !issueParty) {
        throw new Error(t('validation.partyRequiredForCredit'));
      }
      const normalizedCode = issueCode.trim().toUpperCase();
      if (normalizedCode !== '' && !GIFT_CARD_CODE_PREFIX_PATTERN.test(normalizedCode)) {
        throw new Error(t('validation.codeInvalid'));
      }
      let expiresInDays: number | null = null;
      if (issueValidityDays.trim() !== '') {
        if (!/^\d+$/.test(issueValidityDays.trim())) throw new Error(t('validation.validityInvalid'));
        const days = Number.parseInt(issueValidityDays.trim(), 10);
        if (days < 1 || days > GIFT_CARD_MAX_VALIDITY_DAYS) throw new Error(t('validation.validityInvalid'));
        expiresInDays = days;
      }
      const res = await client.crm.giftCards.issue({
        kind: issueKind,
        amount: parsedAmount,
        currency: 'VND',
        ...(normalizedCode !== '' ? { code: normalizedCode } : {}),
        ...(issueParty ? { partyId: issueParty.id } : {}),
        ...(issueRecipientLabel.trim() !== '' ? { recipientLabel: issueRecipientLabel.trim() } : {}),
        ...(issueNote.trim() !== '' ? { note: issueNote.trim() } : {}),
        expiresInDays,
      });
      if (!issueCreateLink) {
        return { ...res, publicLink: null, linkError: null as string | null };
      }
      try {
        const publicLink = await client.crm.giftCards.linkCreate({ giftCardId: res.card.id });
        return { ...res, publicLink, linkError: null as string | null };
      } catch (linkErr) {
        return { ...res, publicLink: null, linkError: errorMessage(linkErr) };
      }
    },
    onSuccess: (res) => {
      setIssueError(null);
      invalidateGiftCards();
      toast(t('toast.issued'), 'success');
      if (res.publicLink) {
        const url = `${window.location.origin}${res.publicLink.path}`;
        setSessionLinks((prev) => ({ ...prev, [res.card.id]: url }));
        setIssuedShareUrl(url);
        setIssuedCardForLinkRetry(null);
        setIssuedLinkError(null);
      } else if (res.linkError) {
        setIssuedCardForLinkRetry({ id: res.card.id, code: res.card.code });
        setIssuedLinkError(res.linkError);
      } else {
        setIssuedCardForLinkRetry(null);
        setIssuedLinkError(null);
        setIssueOpen(false);
      }
    },
    onError: (err) => setIssueError(errorMessage(err)),
  });

  const retryIssueLinkMutation = useMutation({
    mutationFn: (giftCardId: string) => client.crm.giftCards.linkCreate({ giftCardId }),
    onSuccess: (res) => {
      const url = `${window.location.origin}${res.path}`;
      setSessionLinks((prev) => ({ ...prev, [res.giftCardId]: url }));
      setIssuedShareUrl(url);
      setIssuedCardForLinkRetry(null);
      setIssuedLinkError(null);
      invalidateGiftCards();
      toast(t('toast.linkCreated'), 'success');
    },
    onError: (err) => setIssuedLinkError(errorMessage(err)),
  });

  const redeemMutation = useMutation({
    mutationFn: () => {
      if (!redeemCard) throw new Error(t('validation.amountInvalid'));
      const parsedAmount = parseMoneyInput(redeemAmount);
      if (!parsedAmount) throw new Error(t('validation.amountInvalid'));
      return client.crm.giftCards.redeem({
        giftCardId: redeemCard.id,
        amount: parsedAmount,
        ...(redeemNote.trim() !== '' ? { note: redeemNote.trim() } : {}),
      });
    },
    onSuccess: () => {
      setRedeemError(null);
      setRedeemCard(null);
      setRedeemAmount('');
      setRedeemNote('');
      invalidateGiftCards();
      toast(t('toast.redeemed'), 'success');
    },
    onError: (err) => setRedeemError(errorMessage(err)),
  });

  const voidMutation = useMutation({
    mutationFn: () => {
      if (!voidCard) throw new Error('missing card');
      return client.crm.giftCards.void({
        giftCardId: voidCard.id,
        ...(voidReason.trim() !== '' ? { reason: voidReason.trim() } : {}),
      });
    },
    onSuccess: () => {
      setVoidError(null);
      setVoidCard(null);
      setVoidReason('');
      invalidateGiftCards();
      toast(t('toast.voided'), 'success');
    },
    onError: (err) => setVoidError(errorMessage(err)),
  });

  const createLinkMutation = useMutation({
    mutationFn: (cardId: string) => client.crm.giftCards.linkCreate({ giftCardId: cardId }),
    onSuccess: async (res) => {
      setActionError(null);
      const url = `${window.location.origin}${res.path}`;
      setSessionLinks((prev) => ({ ...prev, [res.giftCardId]: url }));
      invalidateGiftCards();
      const copied = await copyTextToClipboard(url);
      toast(copied ? t('toast.linkCopied') : t('toast.linkCreated'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const revokeLinkMutation = useMutation({
    mutationFn: (cardId: string) => client.crm.giftCards.linkRevoke({ giftCardId: cardId }),
    onSuccess: (_res, cardId) => {
      setActionError(null);
      setSessionLinks((prev) => {
        const next = { ...prev };
        delete next[cardId];
        return next;
      });
      invalidateGiftCards();
      toast(t('toast.linkRevoked'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const remindRequestSeqRef = useRef(0);
  const activeRemindCardIdRef = useRef<string | null>(null);

  const closeReminderDialog = () => {
    remindRequestSeqRef.current += 1;
    activeRemindCardIdRef.current = null;
    setRemindCard(null);
    setRemindDraft(null);
    setRemindSubject('');
    setRemindBody('');
    setRemindError(null);
  };

  const draftReminderMutation = useMutation({
    mutationFn: ({ cardId }: { cardId: string; seq: number }) =>
      client.crm.giftCards.draftExpiryReminder({ giftCardId: cardId, locale }),
    onSuccess: (res, vars) => {
      if (
        vars.seq !== remindRequestSeqRef.current ||
        activeRemindCardIdRef.current !== vars.cardId ||
        res.giftCardId !== vars.cardId
      ) {
        return;
      }
      setRemindError(null);
      setRemindDraft(res);
      setRemindSubject(res.subject);
      setRemindBody(res.body);
    },
    onError: (err, vars) => {
      if (vars.seq !== remindRequestSeqRef.current || activeRemindCardIdRef.current !== vars.cardId) {
        return;
      }
      setRemindError(errorMessage(err));
    },
  });

  const sendReminderMutation = useMutation({
    mutationFn: () => {
      if (!remindCard || !remindDraft || remindDraft.giftCardId !== remindCard.id) {
        throw new Error('missing matching card draft');
      }
      return client.crm.giftCards.sendExpiryReminder({
        giftCardId: remindCard.id,
        expectedBalanceAmount: remindDraft.balanceAmount,
        expectedExpiresAt: remindDraft.expiresAt,
        ...(remindCard.partyEmail?.trim() ? { expectedRecipientEmail: remindCard.partyEmail.trim().toLowerCase() } : {}),
        ...(remindSubject.trim() !== '' ? { subject: remindSubject.trim() } : {}),
        ...(remindBody.trim() !== '' ? { body: remindBody.trim() } : {}),
      });
    },
    onSuccess: () => {
      closeReminderDialog();
      invalidateGiftCards();
      toast(t('toast.reminderSent'), 'success');
    },
    onError: (err) => setRemindError(errorMessage(err)),
  });

  const draftPromoMutation = useMutation({
    mutationFn: () =>
      client.crm.giftCards.draftPromoCopy({
        occasion: promoOccasion,
        amountsVnd: [...GIFT_CARD_PRESET_AMOUNTS_VND],
        locale,
        ...(promoNote.trim() !== '' ? { note: promoNote.trim() } : {}),
      }),
    onSuccess: (res) => {
      setPromoError(null);
      setPromoDraft(res);
    },
    onError: (err) => setPromoError(errorMessage(err)),
  });

  const closeIssueDialog = () => {
    setIssueOpen(false);
    setIssuedShareUrl(null);
    setIssuedCardForLinkRetry(null);
    setIssuedLinkError(null);
    setIssueError(null);
  };

  const openIssueDialog = (defaultKind: GiftCardKind = 'gift_card') => {
    setIssueKind(defaultKind);
    setIssueAmount(GIFT_CARD_PRESET_AMOUNTS_VND[0]);
    setIssueCode('');
    setIssueParty(null);
    setIssueRecipientLabel('');
    setIssueValidityDays('365');
    setIssueNote('');
    setIssueCreateLink(true);
    setIssueError(null);
    setIssuedShareUrl(null);
    setIssuedCardForLinkRetry(null);
    setIssuedLinkError(null);
    setIssueOpen(true);
  };

  const openReminderDialog = (card: GiftCardView) => {
    const seq = remindRequestSeqRef.current + 1;
    remindRequestSeqRef.current = seq;
    activeRemindCardIdRef.current = card.id;
    setRemindCard(card);
    setRemindDraft(null);
    setRemindSubject('');
    setRemindBody('');
    setRemindError(null);
    draftReminderMutation.mutate({ cardId: card.id, seq });
  };

  const handleCopySessionLink = async (card: GiftCardView) => {
    const existing = sessionLinks[card.id];
    if (existing) {
      const ok = await copyTextToClipboard(existing);
      toast(ok ? t('toast.linkCopied') : t('toast.copyFailed'), ok ? 'success' : 'error');
      return;
    }
    createLinkMutation.mutate(card.id);
  };

  const cards = listQuery.data?.cards ?? [];
  const activeCount = listQuery.data?.activeCount ?? 0;
  const expiringSoonCount = listQuery.data?.expiringSoonCount ?? 0;
  const totalActiveBalanceVnd = listQuery.data?.totalActiveBalanceVnd ?? '0';

  return (
    <div className="space-y-6" data-testid="gift-cards-page">
      <ScreenTitle name={t('title')} />
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => {
                  setPromoError(null);
                  setPromoOpen(true);
                }}
                data-testid="gift-cards-promo-draft-btn"
              >
                {t('actions.draftPromo')}
              </Button>
            )}
            {canManage && (
              <Button
                type="button"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => openIssueDialog('gift_card')}
                data-testid="gift-cards-issue-btn"
              >
                {t('actions.issue')}
              </Button>
            )}
          </div>
        }
      />

      <StatStrip columns={3}>
        <StatCard label={t('stats.active')} value={String(activeCount)} />
        <StatCard
          label={t('stats.expiringSoon')}
          value={String(expiringSoonCount)}
          onClick={() => setStatusFilter(statusFilter === 'expiring_soon' ? 'all' : 'expiring_soon')}
        />
        <StatCard label={t('stats.totalActiveBalance')} value={formatMoney(totalActiveBalanceVnd, locale, 'VND')} />
      </StatStrip>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filters.kindLabel')}>
          {(['all', 'gift_card', 'store_credit'] as const).map((k) => (
            <Button
              key={k}
              type="button"
              size="sm"
              variant={kindFilter === k ? 'default' : 'outline'}
              aria-pressed={kindFilter === k}
              className={PHONE_TARGET}
              onClick={() => setKindFilter(k)}
              data-testid={`gift-cards-kind-${k}`}
            >
              {t(`filters.kind.${k}`)}
            </Button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filters.statusLabel')}>
          {GIFT_CARD_LIST_FILTERS.map((fKey) => (
            <Button
              key={fKey}
              type="button"
              size="sm"
              variant={statusFilter === fKey ? 'default' : 'outline'}
              aria-pressed={statusFilter === fKey}
              className={PHONE_TARGET}
              onClick={() => setStatusFilter(fKey)}
              data-testid={`gift-cards-status-${fKey}`}
            >
              {t(`filters.status.${fKey}`)}
            </Button>
          ))}
        </div>

        <Input
          type="search"
          className="w-full sm:w-64"
          placeholder={t('filters.searchPlaceholder')}
          aria-label={t('filters.searchPlaceholder')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          data-testid="gift-cards-search"
        />
      </div>

      {actionError && <ErrorText>{actionError}</ErrorText>}

      {listQuery.isLoading ? (
        <TableSkeleton columns={5} rows={4} />
      ) : listQuery.error ? (
        <LoadError error={listQuery.error} refetch={listQuery.refetch} isFetching={listQuery.isFetching} />
      ) : cards.length === 0 ? (
        <Empty
          title={t('emptyTitle')}
          hint={t('emptyHint')}
          action={
            canManage ? (
              <Button type="button" size="sm" className={PHONE_TARGET} onClick={() => openIssueDialog('gift_card')}>
                {t('actions.issue')}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <DataTable
          head={[
            t('columns.code'),
            t('columns.customer'),
            t('columns.balance'),
            t('columns.expiry'),
            t('columns.actions'),
          ]}
          stacked
        >
          {cards.map((card) => (
            <TableRow key={card.id} data-testid="gift-card-row">
              <TableCell data-label={t('columns.code')} className="text-sm">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <CodeText>{card.code}</CodeText>
                    <Badge variant="outline">{t(`kind.${card.kind}`)}</Badge>
                  </div>
                  {card.recipientLabel && (
                    <p className="text-xs text-muted-foreground">{card.recipientLabel}</p>
                  )}
                </div>
              </TableCell>
              <TableCell data-label={t('columns.customer')} className="text-sm">
                {card.partyId && card.partyName ? (
                  card.partyKind === 'organization' ? (
                    <Link
                      to="/$slug/companies/$companyId"
                      params={{ slug, companyId: card.partyId }}
                      className="text-foreground hover:underline"
                    >
                      {card.partyName}
                    </Link>
                  ) : (
                    <Link
                      to="/$slug/contacts/$contactId"
                      params={{ slug, contactId: card.partyId }}
                      className="text-foreground hover:underline"
                    >
                      {card.partyName}
                    </Link>
                  )
                ) : (
                  <span className="text-xs text-muted-foreground">{t('unassigned')}</span>
                )}
              </TableCell>
              <TableCell data-label={t('columns.balance')} className="text-sm">
                <div className="space-y-1">
                  <MoneyText className="font-semibold text-foreground">
                    {formatMoney(card.balanceAmount, locale, card.currency)}
                  </MoneyText>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {t('initialShort', { amount: formatMoney(card.initialAmount, locale, card.currency) })}
                  </p>
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge variant={statusBadgeVariant(card.effectiveStatus)}>
                      {t(`status.${card.effectiveStatus}`)}
                    </Badge>
                    {card.expiringSoon && card.daysUntilExpiry !== null && (
                      <Badge variant="warning" data-testid="gift-card-expiring-badge">
                        {t('expiringInDays', { days: String(card.daysUntilExpiry) })}
                      </Badge>
                    )}
                  </div>
                </div>
              </TableCell>
              <TableCell data-label={t('columns.expiry')} className="text-sm tabular-nums">
                {card.expiresAt ? formatDate(card.expiresAt, locale) : t('noExpiry')}
              </TableCell>
              <TableCell data-label={t('columns.actions')} className="text-sm">
                <div className="flex flex-wrap items-center gap-1.5">
                  {canEdit && card.effectiveStatus === 'active' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => {
                        setRedeemCard(card);
                        setRedeemAmount(card.balanceAmount);
                        setRedeemNote('');
                        setRedeemError(null);
                      }}
                      data-testid="gift-card-redeem-btn"
                    >
                      {t('actions.redeem')}
                    </Button>
                  )}
                  {canEdit && card.effectiveStatus !== 'voided' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      loading={createLinkMutation.isPending && createLinkMutation.variables === card.id}
                      onClick={() => void handleCopySessionLink(card)}
                      data-testid="gift-card-share-link-btn"
                    >
                      {sessionLinks[card.id] ? t('actions.copyLink') : t('actions.createLink')}
                    </Button>
                  )}
                  {canEdit && card.hasActiveLink && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      loading={revokeLinkMutation.isPending && revokeLinkMutation.variables === card.id}
                      onClick={() => revokeLinkMutation.mutate(card.id)}
                      data-testid="gift-card-revoke-link-btn"
                    >
                      {t('actions.revokeLink')}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => setLedgerCard(card)}
                    data-testid="gift-card-ledger-btn"
                  >
                    {t('actions.ledger')}
                  </Button>
                  {canEdit && card.effectiveStatus === 'active' && card.partyEmail && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => openReminderDialog(card)}
                      data-testid="gift-card-remind-btn"
                    >
                      {t('actions.remindExpiry')}
                    </Button>
                  )}
                  {canManage && card.status !== 'voided' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => {
                        setVoidCard(card);
                        setVoidReason('');
                        setVoidError(null);
                      }}
                      data-testid="gift-card-void-btn"
                    >
                      {t('actions.void')}
                    </Button>
                  )}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}

      {/* Issue Gift Card / Store Credit Dialog */}
      <Dialog
        open={issueOpen}
        onOpenChange={(open) => {
          if (open) {
            setIssueOpen(true);
          } else {
            closeIssueDialog();
          }
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" closeLabel={tCommon('close')} data-testid="gift-card-issue-dialog">
          <DialogHeader>
            <DialogTitle>{t('issueDialog.title')}</DialogTitle>
            <DialogDescription>{t('issueDialog.description')}</DialogDescription>
          </DialogHeader>

          {issuedShareUrl ? (
            <div className="space-y-4 py-2" data-testid="gift-card-issued-share">
              <p className="text-sm text-foreground">{t('issueDialog.linkReadyHint')}</p>
              <div className="rounded-lg border border-border bg-muted/30 p-3 font-mono text-xs break-all text-foreground">
                {issuedShareUrl}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={async () => {
                    const ok = await copyTextToClipboard(issuedShareUrl);
                    toast(ok ? t('toast.linkCopied') : t('toast.copyFailed'), ok ? 'success' : 'error');
                  }}
                >
                  {t('actions.copyLink')}
                </Button>
                <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={closeIssueDialog}>
                  {tCommon('close')}
                </Button>
              </div>
            </div>
          ) : issuedCardForLinkRetry ? (
            <div className="space-y-4 py-2" data-testid="gift-card-issued-link-retry">
              <p className="text-sm text-foreground">
                {t('issueDialog.issuedLinkFailedHint', { code: issuedCardForLinkRetry.code })}
              </p>
              {issuedLinkError && <ErrorText>{issuedLinkError}</ErrorText>}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  className={PHONE_TARGET}
                  disabled={retryIssueLinkMutation.isPending}
                  onClick={() => retryIssueLinkMutation.mutate(issuedCardForLinkRetry.id)}
                >
                  {t('issueDialog.retryCreateLink')}
                </Button>
                <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={closeIssueDialog}>
                  {tCommon('close')}
                </Button>
              </div>
            </div>
          ) : (
            <form
              className="space-y-4"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                setIssueError(null);
                issueMutation.mutate();
              }}
            >
              <div className="space-y-1.5">
                <Label>{t('issueDialog.kindLabel')}</Label>
                <div className="grid grid-cols-2 gap-2">
                  {(['gift_card', 'store_credit'] as const).map((k) => (
                    <Button
                      key={k}
                      type="button"
                      size="sm"
                      variant={issueKind === k ? 'default' : 'outline'}
                      aria-pressed={issueKind === k}
                      className={PHONE_TARGET}
                      onClick={() => setIssueKind(k)}
                      data-testid={`gift-card-issue-kind-${k}`}
                    >
                      {t(`kind.${k}`)}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="gift-card-issue-amount">{t('issueDialog.amountLabel')}</Label>
                <div className="flex flex-wrap gap-1.5">
                  {GIFT_CARD_PRESET_AMOUNTS_VND.map((preset) => (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant={issueAmount === preset ? 'default' : 'outline'}
                      className={PHONE_TARGET}
                      onClick={() => setIssueAmount(preset)}
                      data-testid={`gift-card-preset-${preset}`}
                    >
                      {formatMoney(preset, locale, 'VND')}
                    </Button>
                  ))}
                </div>
                <Input
                  id="gift-card-issue-amount"
                  inputMode="decimal"
                  required
                  value={issueAmount}
                  onChange={(e) => setIssueAmount(e.target.value)}
                  data-testid="gift-card-issue-amount-input"
                />
              </div>

              <PartyPicker
                value={issueParty}
                onPick={setIssueParty}
                invalid={issueKind === 'store_credit' && !issueParty && Boolean(issueError)}
                locked={false}
                allowClear={true}
                label={issueKind === 'store_credit' ? t('issueDialog.partyRequiredLabel') : t('issueDialog.partyOptionalLabel')}
                testIdPrefix="gift-card-issue-party"
              />

              <Field label={t('issueDialog.codeLabel')}>
                {(c) => (
                  <Input
                    {...c}
                    maxLength={16}
                    placeholder={t('issueDialog.codePlaceholder')}
                    value={issueCode}
                    onChange={(e) => setIssueCode(e.target.value.toUpperCase())}
                  />
                )}
              </Field>

              <Field label={t('issueDialog.recipientLabel')}>
                {(c) => (
                  <Input
                    {...c}
                    maxLength={GIFT_CARD_RECIPIENT_LABEL_MAX}
                    placeholder={t('issueDialog.recipientPlaceholder')}
                    value={issueRecipientLabel}
                    onChange={(e) => setIssueRecipientLabel(e.target.value)}
                  />
                )}
              </Field>

              <Field label={t('issueDialog.validityLabel')}>
                {(c) => (
                  <Input
                    {...c}
                    type="number"
                    min={1}
                    max={GIFT_CARD_MAX_VALIDITY_DAYS}
                    placeholder={t('issueDialog.validityPlaceholder')}
                    value={issueValidityDays}
                    onChange={(e) => setIssueValidityDays(e.target.value)}
                  />
                )}
              </Field>

              <Field label={t('issueDialog.noteLabel')}>
                {(c) => (
                  <Textarea
                    {...c}
                    rows={2}
                    maxLength={GIFT_CARD_NOTE_MAX}
                    value={issueNote}
                    onChange={(e) => setIssueNote(e.target.value)}
                  />
                )}
              </Field>

              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                <Checkbox
                  checked={issueCreateLink}
                  onCheckedChange={(checked) => setIssueCreateLink(checked === true)}
                />
                <span>{t('issueDialog.createPublicLinkLabel')}</span>
              </label>

              {issueError && <ErrorText>{issueError}</ErrorText>}

              <DialogFooter>
                <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setIssueOpen(false)}>
                  {tCommon('cancel')}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  className={PHONE_TARGET}
                  loading={issueMutation.isPending}
                  disabled={issueMutation.isPending}
                  data-testid="gift-card-issue-submit"
                >
                  {t('issueDialog.submit')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Redeem Balance Dialog */}
      <Dialog open={redeemCard !== null} onOpenChange={(open) => { if (!open) setRedeemCard(null); }}>
        <DialogContent className="sm:max-w-md" closeLabel={tCommon('close')} data-testid="gift-card-redeem-dialog">
          <DialogHeader>
            <DialogTitle>{t('redeemDialog.title')}</DialogTitle>
            <DialogDescription>
              {redeemCard
                ? t('redeemDialog.description', {
                    code: redeemCard.code,
                    balance: formatMoney(redeemCard.balanceAmount, locale, redeemCard.currency),
                  })
                : ''}
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              setRedeemError(null);
              redeemMutation.mutate();
            }}
          >
            <Field label={t('redeemDialog.amountLabel')}>
              {(c) => (
                <Input
                  {...c}
                  inputMode="decimal"
                  required
                  value={redeemAmount}
                  onChange={(e) => setRedeemAmount(e.target.value)}
                  data-testid="gift-card-redeem-amount"
                />
              )}
            </Field>
            <Field label={t('redeemDialog.noteLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={300}
                  value={redeemNote}
                  onChange={(e) => setRedeemNote(e.target.value)}
                />
              )}
            </Field>
            {redeemError && <ErrorText>{redeemError}</ErrorText>}
            <DialogFooter>
              <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setRedeemCard(null)}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" size="sm" className={PHONE_TARGET} loading={redeemMutation.isPending} data-testid="gift-card-redeem-submit">
                {t('redeemDialog.submit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Append-Only Ledger Dialog */}
      <Dialog open={ledgerCard !== null} onOpenChange={(open) => { if (!open) setLedgerCard(null); }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg" closeLabel={tCommon('close')} data-testid="gift-card-ledger-dialog">
          <DialogHeader>
            <DialogTitle>{t('ledgerDialog.title', { code: ledgerCard?.code ?? '' })}</DialogTitle>
            <DialogDescription>{t('ledgerDialog.description')}</DialogDescription>
          </DialogHeader>
          {ledgerQuery.isLoading ? (
            <TableSkeleton columns={3} rows={3} />
          ) : ledgerQuery.error ? (
            <ErrorText>{errorMessage(ledgerQuery.error)}</ErrorText>
          ) : (ledgerQuery.data?.entries ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('ledgerDialog.empty')}</p>
          ) : (
            <ul className="space-y-2">
              {(ledgerQuery.data?.entries ?? []).map((entry) => {
                const isPos = !entry.deltaAmount.startsWith('-');
                return (
                  <li key={entry.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border p-3 text-xs">
                    <div className="space-y-0.5">
                      <p className="font-semibold text-foreground">{t(`entryKind.${entry.entryKind}`)}</p>
                      <p className="text-muted-foreground tabular-nums">{formatDateTime(entry.occurredAt, locale)}</p>
                      {entry.note && <p className="text-muted-foreground">{entry.note}</p>}
                    </div>
                    <div className="text-right tabular-nums">
                      <p className={isPos ? 'font-semibold text-success' : 'font-semibold text-foreground'}>
                        {isPos ? `+${formatMoney(entry.deltaAmount, locale, entry.currency)}` : formatMoney(entry.deltaAmount, locale, entry.currency)}
                      </p>
                      <p className="text-muted-foreground">
                        {t('ledgerDialog.balanceAfter', { amount: formatMoney(entry.balanceAfter, locale, entry.currency) })}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setLedgerCard(null)}>
              {tCommon('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Void Dialog */}
      <Dialog open={voidCard !== null} onOpenChange={(open) => { if (!open) setVoidCard(null); }}>
        <DialogContent className="sm:max-w-md" closeLabel={tCommon('close')} data-testid="gift-card-void-dialog">
          <DialogHeader>
            <DialogTitle>{t('voidDialog.title')}</DialogTitle>
            <DialogDescription>
              {voidCard
                ? t('voidDialog.description', {
                    code: voidCard.code,
                    balance: formatMoney(voidCard.balanceAmount, locale, voidCard.currency),
                  })
                : ''}
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              setVoidError(null);
              voidMutation.mutate();
            }}
          >
            <Field label={t('voidDialog.reasonLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={GIFT_CARD_VOID_REASON_MAX}
                  value={voidReason}
                  onChange={(e) => setVoidReason(e.target.value)}
                />
              )}
            </Field>
            {voidError && <ErrorText>{voidError}</ErrorText>}
            <DialogFooter>
              <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setVoidCard(null)}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" size="sm" variant="destructive" className={PHONE_TARGET} loading={voidMutation.isPending} data-testid="gift-card-void-submit">
                {t('voidDialog.submit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Dy Expiry Reminder Dialog */}
      <Dialog open={remindCard !== null} onOpenChange={(open) => { if (!open) closeReminderDialog(); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" closeLabel={tCommon('close')} data-testid="gift-card-remind-dialog">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <span>{t('remindDialog.title')}</span>
              {remindDraft?.tainted && <AiWrittenBadge actorOrigin="mcp" tainted={true} />}
            </DialogTitle>
            <DialogDescription>
              {remindCard
                ? t('remindDialog.description', {
                    code: remindCard.code,
                    email: remindCard.partyEmail ?? '',
                  })
                : ''}
            </DialogDescription>
          </DialogHeader>
          {draftReminderMutation.isPending || (remindCard !== null && !remindError && (!remindDraft || remindDraft.giftCardId !== remindCard.id)) ? (
            <TableSkeleton columns={1} rows={3} />
          ) : (
            <form
              className="space-y-3"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                if (!remindCard || !remindDraft || remindDraft.giftCardId !== remindCard.id) return;
                setRemindError(null);
                sendReminderMutation.mutate();
              }}
            >
              {remindDraft && remindDraft.ai !== 'used' && (
                <p className="text-xs text-muted-foreground">{t('remindDialog.deterministicHint')}</p>
              )}
              <Field label={t('remindDialog.subjectLabel')}>
                {(c) => (
                  <Input
                    {...c}
                    required
                    maxLength={200}
                    value={remindSubject}
                    onChange={(e) => setRemindSubject(e.target.value)}
                  />
                )}
              </Field>
              <Field label={t('remindDialog.bodyLabel')}>
                {(c) => (
                  <Textarea
                    {...c}
                    required
                    rows={6}
                    maxLength={2000}
                    value={remindBody}
                    onChange={(e) => setRemindBody(e.target.value)}
                  />
                )}
              </Field>
              {remindError && <ErrorText>{remindError}</ErrorText>}
              <DialogFooter>
                <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={closeReminderDialog}>
                  {tCommon('cancel')}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  className={PHONE_TARGET}
                  loading={sendReminderMutation.isPending}
                  disabled={
                    sendReminderMutation.isPending ||
                    !remindCard ||
                    !remindDraft ||
                    remindDraft.giftCardId !== remindCard.id ||
                    remindSubject.trim() === '' ||
                    remindBody.trim() === ''
                  }
                  data-testid="gift-card-remind-send"
                >
                  {t('remindDialog.submit')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Uy Seasonal Promo Copy Draft Dialog */}
      <Dialog open={promoOpen} onOpenChange={setPromoOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" closeLabel={tCommon('close')} data-testid="gift-card-promo-dialog">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <span>{t('promoDialog.title')}</span>
              {promoDraft?.tainted && <AiWrittenBadge actorOrigin="mcp" tainted={true} />}
            </DialogTitle>
            <DialogDescription>{t('promoDialog.description')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <Field label={t('promoDialog.occasionLabel')}>
              {(c) => (
                <NativeSelect
                  {...c}
                  value={promoOccasion}
                  onChange={(e) => setPromoOccasion(e.target.value as GiftCardPromoOccasion)}
                >
                  {GIFT_CARD_PROMO_OCCASIONS.map((occ) => (
                    <option key={occ} value={occ}>
                      {t(`occasions.${occ}`)}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </Field>
            <Field label={t('promoDialog.noteLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={300}
                  placeholder={t('promoDialog.notePlaceholder')}
                  value={promoNote}
                  onChange={(e) => setPromoNote(e.target.value)}
                />
              )}
            </Field>
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={draftPromoMutation.isPending}
              onClick={() => draftPromoMutation.mutate()}
              data-testid="gift-card-promo-generate"
            >
              {t('promoDialog.generate')}
            </Button>
            {promoError && <ErrorText>{promoError}</ErrorText>}
            {promoDraft && (
              <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5 text-sm" data-testid="gift-card-promo-result">
                {promoDraft.ai !== 'used' && (
                  <p className="text-xs text-muted-foreground">{t('promoDialog.deterministicHint')}</p>
                )}
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">{t('promoDialog.headlineLabel')}</p>
                  <p className="font-semibold text-foreground">{promoDraft.headline}</p>
                </div>
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">{t('promoDialog.postLabel')}</p>
                  <p className="whitespace-pre-wrap text-foreground">{promoDraft.socialPost}</p>
                </div>
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">{t('promoDialog.ctaLabel')}</p>
                  <p className="font-medium text-foreground">{promoDraft.cta}</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={async () => {
                    const combined = `${promoDraft.headline}\n\n${promoDraft.socialPost}\n\n${promoDraft.cta}`;
                    const ok = await copyTextToClipboard(combined);
                    toast(ok ? t('toast.promoCopied') : t('toast.copyFailed'), ok ? 'success' : 'error');
                  }}
                >
                  {t('promoDialog.copyAll')}
                </Button>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setPromoOpen(false)}>
              {tCommon('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
