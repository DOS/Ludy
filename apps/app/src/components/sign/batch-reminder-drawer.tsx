// SPDX-License-Identifier: AGPL-3.0-only
// Wave 48B (Slice 160, #12780): Multi-Envelope Batch Reminder Composer drawer.
// 100% deterministic / AI-off: lets SME owners copy ready-to-send Zalo/SMS reminders per envelope
// or as a combined checklist, plus optional 1-click email reminder dispatch with strict #12657
// org/session scope fencing (pins orgSlug + expectedSessionId and aborts on org/session/dialog switch).
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import {
  buildBatchReminderChecklist,
  buildBatchReminderItems,
  buildBatchReminderMessage,
  dispatchScopedBatchEmailReminders,
  shouldInvalidateBatchReminderSession,
  type BatchReminderDispatchResult,
  type BatchReminderDispatchStatus,
  type BatchReminderLocale,
  type BatchReminderTone,
  type ScopedReminderSignerRecord,
} from '../../features/sign/batch-reminder-composer.ts';
import { errorMessage, getCurrentOrg } from '../../lib/api.ts';
import {
  SignSessionMismatchError,
  SignSessionUnverifiedError,
  formatSignSessionError,
  readVerifiedSession,
  signApi,
  subscribeSignAuthStateChange,
  type SignEnvelopeSummary,
} from '../../lib/sign-api.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';

export {
  buildBatchReminderChecklist,
  buildBatchReminderItems,
  buildBatchReminderMessage,
  computeDaysWaiting,
  dispatchScopedBatchEmailReminders,
  extractPendingSigners,
  formatPendingSignersLabel,
  isBatchRemindableEnvelope,
  sanitizeBatchReminderText,
  shouldInvalidateBatchReminderSession,
  type BatchReminderDispatchResult,
  type BatchReminderDispatchStatus,
  type BatchReminderItem,
  type BatchReminderLocale,
  type BatchReminderMessageOptions,
  type BatchReminderPendingSigner,
  type BatchReminderTone,
  type DispatchScopedBatchEmailRemindersInput,
  type DispatchScopedBatchEmailRemindersSummary,
} from '../../features/sign/batch-reminder-composer.ts';

export interface BatchReminderDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly envelopes: readonly SignEnvelopeSummary[];
  readonly slug?: string | undefined;
  readonly orgName?: string | null | undefined;
  readonly canWriteSign?: boolean | undefined;
  readonly canSendEmail?: ((envelopeId: string) => boolean) | undefined;
  readonly nowMs?: number | undefined;
  readonly initialTone?: BatchReminderTone | undefined;
  /** Optional test hooks for deterministic unit/DOM verification. */
  readonly onCopyTextOverride?: ((text: string) => Promise<boolean>) | undefined;
  readonly readVerifiedSessionOverride?: (() => Promise<{ sessionId: string | null }>) | undefined;
  readonly getEnvelopeOverride?: (
    envelopeId: string,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ readonly signers: readonly ScopedReminderSignerRecord[] }>;
  readonly remindEnvelopeOverride?: (
    envelopeId: string,
    signerId?: string,
    options?: { subject?: string | null; message?: string | null },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<unknown>;
}

function dispatchBadgeVariant(
  status: BatchReminderDispatchStatus,
): 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' {
  if (status === 'sent') return 'success';
  if (status === 'sending') return 'secondary';
  if (status === 'skipped_no_email') return 'outline';
  if (status === 'aborted') return 'warning';
  if (status === 'error') return 'destructive';
  return 'outline';
}

export function BatchReminderDrawer({
  open,
  onOpenChange,
  envelopes,
  slug,
  orgName,
  canWriteSign = false,
  canSendEmail,
  nowMs,
  initialTone = 'polite',
  onCopyTextOverride,
  readVerifiedSessionOverride,
  getEnvelopeOverride,
  remindEnvelopeOverride,
}: BatchReminderDrawerProps) {
  const t = useTranslations('sign.batchReminder');
  const common = useTranslations('common');
  const rawLocale = useLocale();
  const locale: BatchReminderLocale = rawLocale === 'en' ? 'en' : 'vi';
  const normalizedSlug = slug ?? '';

  const [tone, setTone] = useState<BatchReminderTone>(initialTone);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [dispatchMap, setDispatchMap] = useState<Record<string, BatchReminderDispatchResult>>({});
  const [abortedNotice, setAbortedNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const activeSlugRef = useRef(normalizedSlug);
  activeSlugRef.current = normalizedSlug;
  const dispatchSeqRef = useRef(0);
  const sessionListenerAbortedSeqRef = useRef(-1);
  const pinnedSessionIdRef = useRef<string | null | undefined>(undefined);
  const abortedSessionNoticeRef = useRef('');
  abortedSessionNoticeRef.current = t('abortedSessionNotice');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dispatchSeqRef.current += 1;
      pinnedSessionIdRef.current = undefined;
    };
  }, []);

  // Invalidate any in-flight email reminder dispatch whenever org slug or drawer open state changes.
  useEffect(() => {
    dispatchSeqRef.current += 1;
    pinnedSessionIdRef.current = undefined;
    setDispatching(false);
    setDispatchMap({});
    setAbortedNotice(null);
    setCopiedId(null);
    setCopiedAll(false);
  }, [normalizedSlug, open]);

  // Invalidate any in-flight email reminder dispatch only on a real session loss or switch (#12657).
  // Same-session SIGNED_IN (e.g. returning from Zalo tab) and TOKEN_REFRESHED do NOT abort.
  useEffect(() => {
    return subscribeSignAuthStateChange((event, nextSessionId) => {
      if (!shouldInvalidateBatchReminderSession(event, nextSessionId, pinnedSessionIdRef.current)) {
        return;
      }
      sessionListenerAbortedSeqRef.current = dispatchSeqRef.current;
      dispatchSeqRef.current += 1;
      pinnedSessionIdRef.current = undefined;
      if (mountedRef.current && openRef.current) {
        const notice = abortedSessionNoticeRef.current;
        setDispatching(false);
        setAbortedNotice(notice);
        setDispatchMap((prev) => {
          let changed = false;
          const next: Record<string, BatchReminderDispatchResult> = { ...prev };
          for (const [id, entry] of Object.entries(prev)) {
            if (entry.status === 'sending') {
              next[id] = { ...entry, status: 'aborted' };
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        toast(notice, 'error');
      }
    });
  }, []);

  const items = useMemo(() => buildBatchReminderItems(envelopes, nowMs), [envelopes, nowMs]);

  const totalPendingSigners = useMemo(
    () => items.reduce((sum, item) => sum + Math.max(item.pendingSigners.length, item.totalSigners - item.signedCount, 0), 0),
    [items],
  );

  const messageById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      map.set(
        item.envelopeId,
        buildBatchReminderMessage(item, {
          tone,
          locale,
          senderOrgName: orgName,
        }),
      );
    }
    return map;
  }, [items, tone, locale, orgName]);

  const copyableItems = useMemo(
    () => items.filter((item) => !item.isExpired && !item.isConfidential),
    [items],
  );

  const expiredIdSet = useMemo(
    () => new Set(items.filter((item) => item.isExpired).map((item) => item.envelopeId)),
    [items],
  );

  const emailEligibleIds = useMemo(
    () =>
      canWriteSign
        ? items
            .filter(
              (item) =>
                !item.isExpired &&
                dispatchMap[item.envelopeId]?.status !== 'sent' &&
                (!canSendEmail || canSendEmail(item.envelopeId)),
            )
            .map((item) => item.envelopeId)
        : [],
    [items, canWriteSign, canSendEmail, dispatchMap],
  );

  useEffect(() => {
    setCopiedId(null);
    setCopiedAll(false);
  }, [tone, locale, orgName]);

  const copyFn = onCopyTextOverride ?? copyTextToClipboard;

  const handleCopyOne = async (envelopeId: string) => {
    const text = messageById.get(envelopeId) ?? '';
    if (!text) return;
    const ok = await copyFn(text);
    if (!mountedRef.current) return;
    if (ok) {
      setCopiedId(envelopeId);
      toast(t('copiedOneToast'));
    } else {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const handleCopyAll = async () => {
    const checklist = buildBatchReminderChecklist(copyableItems, {
      tone,
      locale,
      senderOrgName: orgName,
    });
    if (!checklist) return;
    const ok = await copyFn(checklist);
    if (!mountedRef.current) return;
    if (ok) {
      setCopiedAll(true);
      toast(t('copiedAllToast', { count: String(copyableItems.length) }));
    } else {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const handleSendEmailReminders = async (envelopeIds: readonly string[]) => {
    const allowedIds = canWriteSign
      ? envelopeIds.filter(
          (id) =>
            !expiredIdSet.has(id) &&
            dispatchMap[id]?.status !== 'sent' &&
            (!canSendEmail || canSendEmail(id)),
        )
      : [];
    if (dispatching || allowedIds.length === 0) return;

    const seq = (dispatchSeqRef.current += 1);
    const capturedSlug = normalizedSlug;
    const pinnedSlug = capturedSlug || getCurrentOrg() || null;

    const isScopeCurrent = (): boolean => {
      if (!mountedRef.current || !openRef.current) return false;
      if (dispatchSeqRef.current !== seq) return false;
      if (activeSlugRef.current !== capturedSlug) return false;
      if (pinnedSlug) {
        const liveOrg = getCurrentOrg();
        if (liveOrg && liveOrg !== pinnedSlug) return false;
      }
      return true;
    };

    const describeError = (err: unknown): string =>
      formatSignSessionError(err, locale) ?? errorMessage(err);

    setDispatching(true);
    setAbortedNotice(null);

    try {
      let pinnedSessionId: string | null;
      try {
        const session = readVerifiedSessionOverride
          ? await readVerifiedSessionOverride()
          : await readVerifiedSession();
        pinnedSessionId = session.sessionId;
      } catch (err) {
        if (isScopeCurrent()) {
          const msg =
            err instanceof SignSessionMismatchError || err instanceof SignSessionUnverifiedError
              ? describeError(err)
              : t('abortedSessionNotice');
          setAbortedNotice(msg);
          toast(msg, 'error');
        }
        return;
      }

      if (!isScopeCurrent()) return;
      pinnedSessionIdRef.current = pinnedSessionId;

      const summary = await dispatchScopedBatchEmailReminders({
        envelopeIds: allowedIds,
        targetSlug: pinnedSlug,
        expectedSessionId: pinnedSessionId,
        isScopeCurrent,
        getEnvelope:
          getEnvelopeOverride ??
          ((id, orgSlugArg, sessionArg) => signApi.getEnvelope(id, orgSlugArg, sessionArg)),
        remindEnvelope:
          remindEnvelopeOverride ??
          ((id, signerIdArg, optionsArg, orgSlugArg, sessionArg) =>
            signApi.remindEnvelope(id, signerIdArg, optionsArg, orgSlugArg, sessionArg)),
        formatError: describeError,
        onItemUpdate: (result) => {
          if (!isScopeCurrent()) return;
          setDispatchMap((prev) => ({ ...prev, [result.envelopeId]: result }));
        },
      });

      if (!isScopeCurrent()) {
        if (
          mountedRef.current &&
          summary.aborted &&
          !summary.abortedBySessionError &&
          sessionListenerAbortedSeqRef.current !== seq
        ) {
          toast(t('abortedScopeNotice'), 'error');
        }
        return;
      }

      if (summary.aborted) {
        const notice = summary.abortedBySessionError
          ? t('abortedSessionNotice')
          : t('abortedScopeNotice');
        setAbortedNotice(notice);
        toast(notice, 'error');
      } else if (summary.sentCount > 0 && summary.errorCount === 0) {
        toast(t('emailSentToast', { count: String(summary.sentCount) }));
      } else if (summary.sentCount > 0 && summary.errorCount > 0) {
        toast(
          t('emailPartialToast', {
            sent: String(summary.sentCount),
            failed: String(summary.errorCount),
          }),
          'error',
        );
      } else if (summary.errorCount > 0) {
        toast(t('emailFailedToast'), 'error');
      } else if (summary.skippedCount > 0) {
        toast(t('emailSkippedNoEmailToast'));
      }
    } finally {
      if (dispatchSeqRef.current === seq) {
        pinnedSessionIdRef.current = undefined;
        if (mountedRef.current) {
          setDispatching(false);
        }
      }
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        closeLabel={common('close')}
        className="min-w-0 w-full sm:max-w-2xl"
        data-testid="sign-batch-reminder-drawer"
      >
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2 pr-6">
            <SheetTitle className="[overflow-wrap:anywhere]">{t('drawerTitle')}</SheetTitle>
            <Badge variant="outline">{t('aiOffBadge')}</Badge>
          </div>
          <SheetDescription className="[overflow-wrap:anywhere]">
            {t('drawerDescription')}
          </SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2.5">
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                {t('summaryLine', {
                  envelopes: String(items.length),
                  signers: String(totalPendingSigners),
                })}
              </p>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {t('manualConsentHint')}
              </p>
            </div>
            <div
              role="group"
              aria-label={t('toneGroupAria')}
              className="flex flex-wrap items-center gap-1.5"
            >
              <Button
                type="button"
                size="sm"
                variant={tone === 'polite' ? 'default' : 'outline'}
                className="min-h-11"
                aria-pressed={tone === 'polite'}
                data-testid="sign-batch-reminder-tone-polite"
                onClick={() => {
                  setTone('polite');
                  setCopiedId(null);
                  setCopiedAll(false);
                }}
              >
                {t('tonePolite')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={tone === 'urgent' ? 'default' : 'outline'}
                className="min-h-11"
                aria-pressed={tone === 'urgent'}
                data-testid="sign-batch-reminder-tone-urgent"
                onClick={() => {
                  setTone('urgent');
                  setCopiedId(null);
                  setCopiedAll(false);
                }}
              >
                {t('toneUrgent')}
              </Button>
            </div>
          </div>

          {copyableItems.length > 0 || emailEligibleIds.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              {copyableItems.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  data-testid="sign-batch-reminder-copy-all-btn"
                  onClick={() => void handleCopyAll()}
                >
                  {copiedAll
                    ? t('copiedAllButton')
                    : t('copyAllButton', { count: String(copyableItems.length) })}
                </Button>
              ) : null}
              {emailEligibleIds.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className="min-h-11"
                  loading={dispatching}
                  disabled={dispatching}
                  data-testid="sign-batch-reminder-send-all-email-btn"
                  onClick={() => void handleSendEmailReminders(emailEligibleIds)}
                >
                  {dispatching
                    ? t('sendingEmailButton')
                    : t('sendAllEmailButton', { count: String(emailEligibleIds.length) })}
                </Button>
              ) : null}
            </div>
          ) : null}

          {abortedNotice ? (
            <Alert variant="destructive" data-testid="sign-batch-reminder-aborted-alert">
              <AlertDescription className="[overflow-wrap:anywhere]">{abortedNotice}</AlertDescription>
            </Alert>
          ) : null}

          {items.length === 0 ? (
            <div
              data-testid="sign-batch-reminder-empty"
              className="rounded-lg border border-border bg-card px-4 py-8 text-center"
            >
              <p className="text-sm font-medium text-foreground">{t('emptyTitle')}</p>
              <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {t('emptyHint')}
              </p>
            </div>
          ) : (
            <div className="space-y-3" data-testid="sign-batch-reminder-list">
              {items.map((item) => {
                const message = messageById.get(item.envelopeId) ?? '';
                const dispatch = dispatchMap[item.envelopeId];
                const isCopied = copiedId === item.envelopeId;

                return (
                  <Card
                    key={item.envelopeId}
                    data-testid={`sign-batch-reminder-item-${item.envelopeId}`}
                  >
                    <CardContent className="space-y-3 p-4">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {slug ? (
                              <Link
                                to="/$slug/sign/envelopes/$id"
                                params={{ slug, id: item.envelopeId }}
                                className="text-sm font-semibold text-foreground hover:underline [overflow-wrap:anywhere]"
                              >
                                {item.title}
                              </Link>
                            ) : (
                              <span className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                                {item.title}
                              </span>
                            )}
                            <Badge variant={item.daysWaiting >= 3 ? 'warning' : 'secondary'}>
                              {item.daysWaiting > 0
                                ? t('daysWaitingBadge', { days: String(item.daysWaiting) })
                                : t('sentTodayBadge')}
                            </Badge>
                            {item.isConfidential ? (
                              <Badge variant="outline">{t('confidentialBadge')}</Badge>
                            ) : null}
                            {item.isExpired ? (
                              <Badge variant="destructive">{t('expiredBadge')}</Badge>
                            ) : item.isExpiringSoon ? (
                              <Badge variant="warning">{t('expiringSoonBadge')}</Badge>
                            ) : null}
                            {dispatch && dispatch.status !== 'idle' ? (
                              <Badge
                                variant={dispatchBadgeVariant(dispatch.status)}
                                data-testid={`sign-batch-reminder-status-${item.envelopeId}`}
                              >
                                {dispatch.status === 'sending'
                                  ? t('statusSending')
                                  : dispatch.status === 'sent'
                                    ? t('statusSent')
                                    : dispatch.status === 'skipped_no_email'
                                      ? t('statusSkippedNoEmail')
                                      : dispatch.status === 'aborted'
                                        ? t('statusAborted')
                                        : t('statusError')}
                              </Badge>
                            ) : null}
                          </div>

                          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {t('pendingSignersLabel')}{' '}
                            {item.pendingSigners.length > 0
                              ? item.pendingSigners
                                  .map((signer) =>
                                    `${signer.displayName || t('signerFallback')} (${
                                      signer.status === 'viewed' ? t('signerViewed') : t('signerNotOpened')
                                    })`,
                                  )
                                  .join(', ')
                              : t('pendingCountFallback', {
                                  signed: String(item.signedCount),
                                  total: String(item.totalSigners),
                                })}
                          </p>
                        </div>
                      </div>

                      {item.isConfidential ? (
                        <p
                          data-testid={`sign-batch-reminder-confidential-${item.envelopeId}`}
                          className="rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground [overflow-wrap:anywhere]"
                        >
                          {t('confidentialNoZaloNote')}
                        </p>
                      ) : (
                        <div
                          data-testid={`sign-batch-reminder-preview-${item.envelopeId}`}
                          className="whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-3 text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]"
                        >
                          {message}
                        </div>
                      )}

                      {dispatch?.status === 'error' && dispatch.errorMessage ? (
                        <p className="text-xs text-destructive [overflow-wrap:anywhere]">
                          {dispatch.errorMessage}
                        </p>
                      ) : null}

                      {!item.isExpired ? (
                        <div className="flex flex-wrap items-center gap-2">
                          {!item.isConfidential ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11"
                              data-testid={`sign-batch-reminder-copy-${item.envelopeId}`}
                              onClick={() => void handleCopyOne(item.envelopeId)}
                            >
                              {isCopied ? t('copiedOneButton') : t('copyZaloButton')}
                            </Button>
                          ) : null}
                          {canWriteSign &&
                          dispatch?.status !== 'sent' &&
                          (!canSendEmail || canSendEmail(item.envelopeId)) ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              className="min-h-11"
                              disabled={dispatching}
                              data-testid={`sign-batch-reminder-send-email-${item.envelopeId}`}
                              onClick={() => void handleSendEmailReminders([item.envelopeId])}
                            >
                              {t('sendEmailButton')}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
