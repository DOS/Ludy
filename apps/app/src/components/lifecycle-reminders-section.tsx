// SPDX-License-Identifier: AGPL-3.0-only
// CRM Today card: "Sinh nhật & Đến kỳ mua lại" (#12846, Wave I2).
// Works 100% with AI off: deterministic due-window sweep excluding opted-out, suppressed, erased, archived, snoozed,
// and already-reordered contacts, with 1-click single-use Wave F1 voucher issue, Email sequence enrollment, snooze,
// human-reviewed 1-to-1 reminder send, and monthly birthday campaign draft (draft only; never auto-sends).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  LIFECYCLE_DEFAULT_VOUCHER_PERCENT,
  LIFECYCLE_DEFAULT_VOUCHER_VALIDITY_DAYS,
  LIFECYCLE_SNOOZE_DAYS,
  type LifecycleBirthdayWindow,
  type LifecycleDueItem,
  type LifecycleSnoozeDays,
  type LifecycleSuggestBirthdayCampaignResult,
  type LifecycleSuggestMessageResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDate } from '../lib/format.ts';
import { installedModules } from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { Empty, ErrorText, Field } from './ui.tsx';

type KindFilter = 'all' | 'birthday' | 'reorder';

const isEmailInstalled = (): boolean => {
  try {
    return installedModules().includes('email');
  } catch {
    return false;
  }
};

export function LifecycleRemindersSection({ slug, canEdit }: { slug: string; canEdit: boolean }) {
  const t = useTranslations('deals.lifecycleReminders');
  const { locale } = useLocaleSetting();
  const localeCode = locale.startsWith('en') ? 'en' : 'vi';
  const emailAvailable = isEmailInstalled();

  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [birthdayWindow, setBirthdayWindow] = useState<LifecycleBirthdayWindow>('upcoming_7d');
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState('');
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const pageSize = 50;

  // 1-to-1 message draft / send modal state
  const [messageItem, setMessageItem] = useState<LifecycleDueItem | null>(null);
  const [messagePromoId, setMessagePromoId] = useState<string | null>(null);
  const [messageCheckoutSlug, setMessageCheckoutSlug] = useState<string>('');
  const [messageSubject, setMessageSubject] = useState('');
  const [messageBody, setMessageBody] = useState('');
  const [messageDraftMeta, setMessageDraftMeta] = useState<LifecycleSuggestMessageResult | null>(null);
  const messageDraftReqRef = useRef(0);

  // Monthly birthday campaign draft dialog state (draft only; human approves before send)
  const [campaignOpen, setCampaignOpen] = useState(false);
  const [campaignChannel, setCampaignChannel] = useState<'email' | 'zalo_oa'>('email');
  const [campaignDraft, setCampaignDraft] = useState<LifecycleSuggestBirthdayCampaignResult | null>(null);
  const [campaignSubject, setCampaignSubject] = useState('');
  const [campaignPreviewText, setCampaignPreviewText] = useState('');
  const [campaignBody, setCampaignBody] = useState('');

  // Track newly issued voucher IDs per row so the 1-to-1 send dialog can attach them cleanly
  const [issuedPromoByKey, setIssuedPromoByKey] = useState<Record<string, { promoCodeId: string; code: string }>>({});

  const dueQuery = useQuery(
    orpc.crm.lifecycle.dueList.queryOptions({
      input: {
        kind: kindFilter,
        birthdayWindow,
        limit: pageSize,
        offset,
      },
    }),
  );

  const sequencesQuery = useQuery({
    ...orpc.email.sequences.queryOptions({ input: {} }),
    enabled: emailAvailable && canEdit,
  });
  const activeSequences = (sequencesQuery.data?.sequences ?? []).filter((s) => s.status === 'active');

  const refreshDue = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.lifecycle.dueList.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.today.list.key() });
  };

  const issueVoucher = useMutation({
    mutationFn: (item: LifecycleDueItem) =>
      client.crm.lifecycle.issueVoucher({
        partyId: item.partyId,
        kind: item.kind,
        cycleKey: item.cycleKey,
        dueOn: item.dueOn,
        quotePresetId: item.quotePresetId,
        sourceOrderId: item.sourceOrderId,
        discountKind: 'percent',
        discountValue: LIFECYCLE_DEFAULT_VOUCHER_PERCENT,
        validityDays: LIFECYCLE_DEFAULT_VOUCHER_VALIDITY_DAYS,
      }),
    onSuccess: (res, item) => {
      const rowKey = `${item.kind}:${item.partyId}:${item.cycleKey}`;
      setIssuedPromoByKey((prev) => ({
        ...prev,
        [rowKey]: { promoCodeId: res.promoCodeId, code: res.code },
      }));
      setNotice(
        res.alreadyIssued
          ? t('voucherAlreadyIssued', { code: res.code, name: item.partyName })
          : t('voucherIssuedResult', { code: res.code, name: item.partyName }),
      );
      refreshDue();
      noticeRef.current?.focus();
    },
  });

  const enrollSequence = useMutation({
    mutationFn: ({ item, sequenceId }: { item: LifecycleDueItem; sequenceId: string }) =>
      client.crm.lifecycle.enrollSequence({
        partyId: item.partyId,
        kind: item.kind,
        cycleKey: item.cycleKey,
        dueOn: item.dueOn,
        quotePresetId: item.quotePresetId,
        sourceOrderId: item.sourceOrderId,
        sequenceId,
      }),
    onSuccess: (res, { item }) => {
      setNotice(
        res.alreadyEnrolled
          ? t('sequenceAlreadyEnrolled', { name: item.partyName })
          : t('sequenceEnrolledResult', { name: item.partyName }),
      );
      refreshDue();
      noticeRef.current?.focus();
    },
  });

  const snooze = useMutation({
    mutationFn: ({ item, days }: { item: LifecycleDueItem; days: LifecycleSnoozeDays }) =>
      client.crm.lifecycle.snooze({
        partyId: item.partyId,
        kind: item.kind,
        cycleKey: item.cycleKey,
        dueOn: item.dueOn,
        quotePresetId: item.quotePresetId,
        sourceOrderId: item.sourceOrderId,
        days,
      }),
    onSuccess: (_res, { item, days }) => {
      setNotice(t('snoozeResult', { name: item.partyName, days: String(days) }));
      refreshDue();
      noticeRef.current?.focus();
    },
  });

  const suggestMessage = useMutation({
    mutationFn: (vars: {
      requestId: number;
      item: LifecycleDueItem;
      promoCodeId: string | null;
      checkoutSlug: string | null;
    }) =>
      client.crm.lifecycle.suggestMessage({
        partyId: vars.item.partyId,
        kind: vars.item.kind,
        quotePresetId: vars.item.quotePresetId,
        promoCodeId: vars.promoCodeId,
        checkoutSlug: vars.checkoutSlug,
        locale: localeCode,
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== messageDraftReqRef.current) return;
      setMessageDraftMeta(res);
      setMessageSubject(res.subject);
      setMessageBody(res.body);
    },
  });

  const sendReminder = useMutation({
    mutationFn: () => {
      if (!messageItem) throw new Error('No recipient selected');
      return client.crm.lifecycle.sendReminder({
        partyId: messageItem.partyId,
        contactPointId: messageItem.contactPointId,
        kind: messageItem.kind,
        cycleKey: messageItem.cycleKey,
        dueOn: messageItem.dueOn,
        quotePresetId: messageItem.quotePresetId,
        sourceOrderId: messageItem.sourceOrderId,
        promoCodeId: messagePromoId,
        checkoutSlug: messageCheckoutSlug || null,
        subject: messageSubject.trim(),
        body: messageBody.trim(),
        locale: localeCode,
      });
    },
    onSuccess: () => {
      const targetName = messageItem?.partyName ?? '';
      messageDraftReqRef.current += 1;
      setMessageItem(null);
      setMessageDraftMeta(null);
      setNotice(t('messageSentResult', { name: targetName }));
      refreshDue();
      noticeRef.current?.focus();
    },
  });

  const suggestCampaign = useMutation({
    mutationFn: (channel: 'email' | 'zalo_oa') =>
      client.crm.lifecycle.suggestBirthdayCampaign({
        channel,
        locale: localeCode,
      }),
    onSuccess: (res) => {
      setCampaignDraft(res);
      setCampaignSubject(res.subject);
      setCampaignPreviewText(res.previewText);
      setCampaignBody(res.bodyMarkdown);
    },
  });

  const openMessageModal = (item: LifecycleDueItem) => {
    const rowKey = `${item.kind}:${item.partyId}:${item.cycleKey}`;
    const issued = issuedPromoByKey[rowKey] ?? null;
    const promoId = issued?.promoCodeId ?? item.existingPromoCodeId ?? null;
    // Party-restricted personal vouchers apply on staff quotes/orders, never on unauthenticated public /p/<slug> checkouts.
    const defaultSlug = promoId ? '' : (item.suggestedCheckoutSlug ?? '');
    const requestId = messageDraftReqRef.current + 1;
    messageDraftReqRef.current = requestId;
    setMessageItem(item);
    setMessagePromoId(promoId);
    setMessageCheckoutSlug(defaultSlug);
    setMessageSubject('');
    setMessageBody('');
    setMessageDraftMeta(null);
    sendReminder.reset();
    suggestMessage.reset();
    suggestMessage.mutate({
      requestId,
      item,
      promoCodeId: promoId,
      checkoutSlug: defaultSlug || null,
    });
  };

  const openCampaignModal = () => {
    setCampaignOpen(true);
    setCampaignDraft(null);
    suggestCampaign.reset();
    suggestCampaign.mutate(campaignChannel);
  };

  const rows = dueQuery.data?.items ?? [];
  const birthdayCount = dueQuery.data?.birthdayCount ?? 0;
  const reorderCount = dueQuery.data?.reorderCount ?? 0;
  const totalCount = dueQuery.data?.total ?? 0;
  const currentPage = Math.floor(offset / pageSize) + 1;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const checkoutSlugs = dueQuery.data?.availableCheckoutSlugs ?? [];
  const mutationError = issueVoucher.error ?? enrollSequence.error ?? snooze.error;

  useEffect(() => {
    if (!dueQuery.data || offset === 0) return;
    if (offset >= totalCount) {
      const lastValidOffset = totalCount > 0 ? Math.floor((totalCount - 1) / pageSize) * pageSize : 0;
      setOffset(lastValidOffset);
    }
  }, [dueQuery.data, offset, totalCount, pageSize]);

  return (
    <section
      className="space-y-3 border-t border-border pt-4"
      aria-labelledby="lifecycle-reminders-title"
      data-testid="lifecycle-reminders"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 id="lifecycle-reminders-title" className="text-base font-semibold text-foreground">
            {t('title')}
          </h3>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {canEdit && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={openCampaignModal}
            data-testid="lifecycle-birthday-campaign-btn"
          >
            {t('draftBirthdayCampaign')}
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filterKindLabel')}>
          <Button
            type="button"
            size="sm"
            variant={kindFilter === 'all' ? 'default' : 'outline'}
            className={PHONE_TARGET}
            aria-pressed={kindFilter === 'all'}
            onClick={() => {
              setKindFilter('all');
              setOffset(0);
            }}
            data-testid="lifecycle-filter-all"
          >
            {t('filterAll', { count: String(birthdayCount + reorderCount) })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={kindFilter === 'birthday' ? 'default' : 'outline'}
            className={PHONE_TARGET}
            aria-pressed={kindFilter === 'birthday'}
            onClick={() => {
              setKindFilter('birthday');
              setOffset(0);
            }}
            data-testid="lifecycle-filter-birthday"
          >
            {t('filterBirthday', { count: String(birthdayCount) })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={kindFilter === 'reorder' ? 'default' : 'outline'}
            className={PHONE_TARGET}
            aria-pressed={kindFilter === 'reorder'}
            onClick={() => {
              setKindFilter('reorder');
              setOffset(0);
            }}
            data-testid="lifecycle-filter-reorder"
          >
            {t('filterReorder', { count: String(reorderCount) })}
          </Button>
        </div>

        {kindFilter !== 'reorder' && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('birthdayWindowLabel')}>
            <Button
              type="button"
              size="xs"
              variant={birthdayWindow === 'upcoming_7d' ? 'default' : 'outline'}
              className={PHONE_TARGET}
              aria-pressed={birthdayWindow === 'upcoming_7d'}
              onClick={() => {
                setBirthdayWindow('upcoming_7d');
                setOffset(0);
              }}
              data-testid="lifecycle-window-7d"
            >
              {t('window7d')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={birthdayWindow === 'this_month' ? 'default' : 'outline'}
              className={PHONE_TARGET}
              aria-pressed={birthdayWindow === 'this_month'}
              onClick={() => {
                setBirthdayWindow('this_month');
                setOffset(0);
              }}
              data-testid="lifecycle-window-month"
            >
              {t('windowThisMonth')}
            </Button>
          </div>
        )}
      </div>

      <p ref={noticeRef} tabIndex={-1} role="status" aria-live="polite" className="text-sm text-muted-foreground outline-none">
        {notice}
      </p>
      {dueQuery.error !== null && <ErrorText>{errorMessage(dueQuery.error)}</ErrorText>}
      {mutationError !== null && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

      {dueQuery.isPending ? (
        <p className="text-sm text-muted-foreground">{t('loading')}</p>
      ) : rows.length === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <ul className="space-y-2" aria-label={t('title')}>
          {rows.map((item) => {
            const rowKey = `${item.kind}:${item.partyId}:${item.cycleKey}`;
            const issued = issuedPromoByKey[rowKey];
            const promoCode = issued?.code ?? item.existingPromoCode;
            return (
              <li
                key={rowKey}
                data-testid="lifecycle-reminder-row"
                data-kind={item.kind}
                data-party-id={item.partyId}
                className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-card p-3 text-sm"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{item.partyName}</span>
                    <Badge variant={item.kind === 'birthday' ? 'brand' : 'warning'}>
                      {item.kind === 'birthday' ? t('badgeBirthday') : t('badgeReorder')}
                    </Badge>
                    {promoCode && (
                      <Badge variant="success" data-testid="lifecycle-promo-badge">
                        {t('promoCodeBadge', { code: promoCode })}
                      </Badge>
                    )}
                  </div>
                  {item.kind === 'birthday' ? (
                    <p className="text-xs text-foreground">
                      {item.daysDelta === 0
                        ? t('birthdayToday', { date: formatDate(item.dueOn, locale) })
                        : item.daysDelta < 0
                          ? t('birthdayPassed', {
                              date: formatDate(item.dueOn, locale),
                              days: String(Math.abs(item.daysDelta)),
                            })
                          : t('birthdayUpcoming', {
                              date: formatDate(item.dueOn, locale),
                              days: String(item.daysDelta),
                            })}
                    </p>
                  ) : (
                    <>
                      <p className="text-xs text-muted-foreground">
                        {item.itemName ?? t('unknownProduct')}
                        {item.reorderCycleDays != null && ` · ${t('reorderCycleMeta', { days: String(item.reorderCycleDays) })}`}
                        {item.lastOrderPaidOn && ` · ${t('lastOrderMeta', { date: formatDate(item.lastOrderPaidOn, locale) })}`}
                      </p>
                      <p className="text-xs text-foreground">
                        {item.daysDelta < 0
                          ? t('reorderOverdue', {
                              date: formatDate(item.dueOn, locale),
                              days: String(Math.abs(item.daysDelta)),
                            })
                          : t('reorderDueToday', { date: formatDate(item.dueOn, locale) })}
                      </p>
                    </>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {canEdit && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        disabled={issueVoucher.isPending}
                        onClick={() => {
                          setNotice('');
                          issueVoucher.reset();
                          issueVoucher.mutate(item);
                        }}
                        data-testid="lifecycle-issue-voucher-btn"
                      >
                        {promoCode ? t('viewVoucherBtn') : t('issueVoucherBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        className={PHONE_TARGET}
                        onClick={() => openMessageModal(item)}
                        data-testid="lifecycle-draft-message-btn"
                      >
                        {t('draftMessageBtn')}
                      </Button>
                      {emailAvailable && activeSequences.length > 0 && (
                        <NativeSelect
                          size="sm"
                          value=""
                          disabled={enrollSequence.isPending}
                          className={PHONE_TARGET}
                          aria-label={t('enrollSequenceAria', { name: item.partyName })}
                          data-testid="lifecycle-enroll-sequence-select"
                          onChange={(e) => {
                            if (!e.target.value) return;
                            setNotice('');
                            enrollSequence.reset();
                            enrollSequence.mutate({ item, sequenceId: e.target.value });
                          }}
                        >
                          <NativeSelectOption value="">{t('enrollSequencePlaceholder')}</NativeSelectOption>
                          {activeSequences.map((seq) => (
                            <NativeSelectOption key={seq.id} value={seq.id}>
                              {seq.name}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      )}
                      <NativeSelect
                        size="sm"
                        value=""
                        disabled={snooze.isPending}
                        className={PHONE_TARGET}
                        aria-label={t('snoozeAria', { name: item.partyName })}
                        data-testid="lifecycle-snooze-select"
                        onChange={(e) => {
                          if (!e.target.value) return;
                          setNotice('');
                          snooze.reset();
                          snooze.mutate({ item, days: Number(e.target.value) as LifecycleSnoozeDays });
                        }}
                      >
                        <NativeSelectOption value="">{t('snoozePlaceholder')}</NativeSelectOption>
                        {LIFECYCLE_SNOOZE_DAYS.map((days) => (
                          <NativeSelectOption key={days} value={String(days)}>
                            {t('snoozeDays', { days: String(days) })}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </>
                  )}
                  <Link
                    to="/$slug/contacts"
                    params={{ slug }}
                    className={buttonVariants({ variant: 'ghost', size: 'sm', className: PHONE_TARGET })}
                    data-testid="lifecycle-open-contact-link"
                  >
                    {t('openContact')}
                  </Link>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {(totalCount > pageSize || offset > 0) && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-muted-foreground"
          data-testid="lifecycle-pagination"
        >
          <span>
            {t('pageStatus', { page: String(currentPage), totalPages: String(totalPages), total: String(totalCount) })}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              disabled={offset === 0 || dueQuery.isFetching}
              onClick={() => setOffset((prev) => Math.max(0, prev - pageSize))}
              data-testid="lifecycle-prev-page"
            >
              {t('prevPage')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              disabled={offset + pageSize >= totalCount || dueQuery.isFetching}
              onClick={() => setOffset((prev) => prev + pageSize)}
              data-testid="lifecycle-next-page"
            >
              {t('nextPage')}
            </Button>
          </div>
        </div>
      )}

      {/* 1-to-1 care/reorder message draft & human send dialog */}
      <Dialog
        open={messageItem !== null}
        onOpenChange={(open) => {
          if (!open) {
            messageDraftReqRef.current += 1;
            setMessageItem(null);
            setMessageDraftMeta(null);
          }
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl" closeLabel={t('close')} data-testid="lifecycle-message-dialog">
          <DialogHeader>
            <DialogTitle>
              {messageItem
                ? t(messageItem.kind === 'birthday' ? 'messageDialogBirthdayTitle' : 'messageDialogReorderTitle', {
                    name: messageItem.partyName,
                  })
                : t('draftMessageBtn')}
            </DialogTitle>
            <DialogDescription>{t('messageDialogHint')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {messageItem?.email && (
              <p className="text-xs text-muted-foreground" data-testid="lifecycle-message-recipient">
                {t('recipientEmailLabel', { email: messageItem.email })}
              </p>
            )}
            {messageDraftMeta && (
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={messageDraftMeta.tainted ? 'proposal' : 'outline'}>
                  {messageDraftMeta.ai === 'used' ? t('draftStateAi') : t('draftStateTemplate')}
                </Badge>
                {messageDraftMeta.promoCode && (
                  <Badge variant="success">{t('promoCodeBadge', { code: messageDraftMeta.promoCode })}</Badge>
                )}
              </div>
            )}

            {checkoutSlugs.length > 0 && messageItem && !messagePromoId && (
              <Field label={t('checkoutLinkLabel')} id="lifecycle-checkout-slug">
                {(c) => (
                  <NativeSelect
                    {...c}
                    className={PHONE_TARGET}
                    value={messageCheckoutSlug}
                    onChange={(e) => {
                      const nextSlug = e.target.value;
                      const requestId = messageDraftReqRef.current + 1;
                      messageDraftReqRef.current = requestId;
                      setMessageCheckoutSlug(nextSlug);
                      suggestMessage.mutate({
                        requestId,
                        item: messageItem,
                        promoCodeId: messagePromoId,
                        checkoutSlug: nextSlug || null,
                      });
                    }}
                    data-testid="lifecycle-checkout-slug-select"
                  >
                    <NativeSelectOption value="">{t('checkoutLinkNone')}</NativeSelectOption>
                    {checkoutSlugs.map((opt) => (
                      <NativeSelectOption key={opt.slug} value={opt.slug}>
                        {`${opt.title} (/p/${opt.slug})`}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            )}

            <Field label={t('messageSubjectLabel')} id="lifecycle-message-subject">
              {(c) => (
                <Input
                  {...c}
                  className={PHONE_TARGET}
                  maxLength={160}
                  value={messageSubject}
                  onChange={(e) => setMessageSubject(e.target.value)}
                  data-testid="lifecycle-message-subject-input"
                />
              )}
            </Field>

            <Field label={t('messageBodyLabel')} id="lifecycle-message-body">
              {(c) => (
                <Textarea
                  {...c}
                  rows={6}
                  maxLength={2000}
                  value={messageBody}
                  onChange={(e) => setMessageBody(e.target.value)}
                  data-testid="lifecycle-message-body-input"
                />
              )}
            </Field>

            {suggestMessage.error !== null && <ErrorText>{errorMessage(suggestMessage.error)}</ErrorText>}
            {sendReminder.error !== null && <ErrorText>{errorMessage(sendReminder.error)}</ErrorText>}
            {messageItem && !messageItem.email && (
              <p className="text-xs text-muted-foreground">{t('noEmailCopyHint')}</p>
            )}
          </div>

          <DialogFooter className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              disabled={!messageBody.trim()}
              onClick={() => {
                const text = `${messageSubject}\n\n${messageBody}`;
                void navigator.clipboard
                  .writeText(text)
                  .then(() => toast(t('copiedToast'), 'success'))
                  .catch(() => toast(t('copyFailedToast'), 'error'));
              }}
              data-testid="lifecycle-message-copy-btn"
            >
              {t('copyMessageBtn')}
            </Button>
            {messageItem?.email && (
              <Button
                type="button"
                size="sm"
                className={PHONE_TARGET}
                loading={sendReminder.isPending}
                disabled={sendReminder.isPending || suggestMessage.isPending || !messageSubject.trim() || !messageBody.trim()}
                onClick={() => sendReminder.mutate()}
                data-testid="lifecycle-message-send-btn"
              >
                {t('sendReminderBtn')}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setMessageItem(null)}
            >
              {t('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Monthly "Sinh nhật tháng N" draft campaign dialog (draft only; never auto-sends) */}
      <Dialog open={campaignOpen} onOpenChange={setCampaignOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl" closeLabel={t('close')} data-testid="lifecycle-campaign-dialog">
          <DialogHeader>
            <DialogTitle>{t('campaignDialogTitle')}</DialogTitle>
            <DialogDescription>{t('campaignDialogHint')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('campaignChannelLabel')}>
              <Button
                type="button"
                size="sm"
                variant={campaignChannel === 'email' ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={campaignChannel === 'email'}
                onClick={() => {
                  setCampaignChannel('email');
                  suggestCampaign.mutate('email');
                }}
                data-testid="lifecycle-campaign-channel-email"
              >
                {t('channelEmail')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={campaignChannel === 'zalo_oa' ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={campaignChannel === 'zalo_oa'}
                onClick={() => {
                  setCampaignChannel('zalo_oa');
                  suggestCampaign.mutate('zalo_oa');
                }}
                data-testid="lifecycle-campaign-channel-zalo"
              >
                {t('channelZaloOa')}
              </Button>
            </div>

            {suggestCampaign.isPending && <p className="text-xs text-muted-foreground">{t('draftingCampaign')}</p>}
            {suggestCampaign.error !== null && <ErrorText>{errorMessage(suggestCampaign.error)}</ErrorText>}

            {campaignDraft && (
              <div className="space-y-3" data-testid="lifecycle-campaign-draft">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {t('campaignEligibleSummary', {
                      month: String(campaignDraft.month),
                      count: String(campaignDraft.eligibleCount),
                    })}
                  </span>
                  <Badge variant={campaignDraft.tainted ? 'proposal' : 'outline'}>
                    {campaignDraft.ai === 'used' ? t('campaignDraftStateAi') : t('draftStateTemplate')}
                  </Badge>
                </div>

                <Field label={t('campaignSubjectLabel')} id="lifecycle-campaign-subject">
                  {(c) => (
                    <Input
                      {...c}
                      className={PHONE_TARGET}
                      value={campaignSubject}
                      onChange={(e) => setCampaignSubject(e.target.value)}
                    />
                  )}
                </Field>

                <Field label={t('campaignPreviewLabel')} id="lifecycle-campaign-preview">
                  {(c) => (
                    <Input
                      {...c}
                      className={PHONE_TARGET}
                      value={campaignPreviewText}
                      onChange={(e) => setCampaignPreviewText(e.target.value)}
                    />
                  )}
                </Field>

                <Field label={t('campaignBodyLabel')} id="lifecycle-campaign-body">
                  {(c) => (
                    <Textarea
                      {...c}
                      rows={6}
                      value={campaignBody}
                      onChange={(e) => setCampaignBody(e.target.value)}
                    />
                  )}
                </Field>

                <p className="text-xs text-muted-foreground">{t('campaignDraftOnlyHint')}</p>
              </div>
            )}
          </div>

          <DialogFooter className="flex flex-wrap gap-2">
            {campaignDraft && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => {
                  const full = `${campaignSubject}\n\n${campaignBody}`;
                  void navigator.clipboard
                    .writeText(full)
                    .then(() => toast(t('copiedToast'), 'success'))
                    .catch(() => toast(t('copyFailedToast'), 'error'));
                }}
                data-testid="lifecycle-campaign-copy-btn"
              >
                {t('copyCampaignBtn')}
              </Button>
            )}
            {emailAvailable && campaignChannel === 'email' && (
              <Link
                to="/$slug/email"
                params={{ slug }}
                className={buttonVariants({ variant: 'default', size: 'sm', className: PHONE_TARGET })}
              >
                {t('openEmailCampaigns')}
              </Link>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setCampaignOpen(false)}
            >
              {t('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
