// SPDX-License-Identifier: AGPL-3.0-only
// Public Client Portal Change Order Approval Card (Wave 33B Slice 2, #10493).
// Renders sent/decided scope change orders with decimal.js-safe delta formatting,
// header-only portal token transport, double-submit guard, and zero internal workspace links.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { money } from '@ludy/l10n-vn';
import {
  PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX,
  PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX,
  vietnamToday,
  type ProjectChangeOrderDecision,
  type ProjectChangeOrderPortalStatus,
  type ProjectPortalPublicChangeOrder,
  type ProjectPortalPublicEsignAcceptance,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from '../ui.tsx';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { formatMinutesAsHours, formatSignedDecimalMoney } from '../../lib/projects-time.ts';
import { publicErrorMessage } from '../../lib/public-errors.ts';
import {
  decidePortalChangeOrder,
  summarizePortalChangeOrders,
} from '../../lib/project-portal.ts';

export interface PortalChangeOrdersCardProps {
  changeOrders: readonly ProjectPortalPublicChangeOrder[];
  token: string;
  esignAcceptance?: ProjectPortalPublicEsignAcceptance | null | undefined;
  defaultSignerName?: string | undefined;
  onSignerNameChange?: ((name: string) => void) | undefined;
  onDecided?: ((updated: ProjectPortalPublicChangeOrder) => void) | undefined;
  onOtpRequired?: (() => void) | undefined;
  onInvalidLink?: (() => void) | undefined;
  onRefresh?: (() => void) | undefined;
  doFetch?: typeof fetch | undefined;
}

function changeOrderPortalStatusVariant(
  status: ProjectChangeOrderPortalStatus,
): 'warning' | 'success' | 'destructive' | 'secondary' {
  if (status === 'sent') return 'warning';
  if (status === 'approved' || status === 'applied') return 'success';
  if (status === 'declined') return 'destructive';
  return 'secondary';
}

export function formatSignedAmountWithPlus(raw: string, locale: Locale): string {
  const dec = money(raw);
  const formatted = formatSignedDecimalMoney(raw, locale, false);
  if (dec.isFinite() && dec.greaterThan(0) && !formatted.startsWith('+')) {
    return `+${formatted}`;
  }
  return formatted;
}

export function formatSignedHoursDelta(minutes: number, locale: Locale): string {
  if (minutes === 0) return '0';
  const sign = minutes > 0 ? '+' : '-';
  return `${sign}${formatMinutesAsHours(Math.abs(minutes), locale)}`;
}

export function formatSignedDaysDelta(days: number): string {
  if (days === 0) return '0';
  return days > 0 ? `+${days}` : `${days}`;
}

export function PortalChangeOrdersCard({
  changeOrders,
  token,
  esignAcceptance = null,
  defaultSignerName = '',
  onSignerNameChange,
  onDecided,
  onOtpRequired,
  onInvalidLink,
  onRefresh,
  doFetch,
}: PortalChangeOrdersCardProps) {
  const t = useTranslations('portal.changeOrders');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const signerInputId = useId();

  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const summary = useMemo(() => summarizePortalChangeOrders(changeOrders), [changeOrders]);
  const isApprovedViaEsign = (item: ProjectPortalPublicChangeOrder) =>
    item.approvedVia === 'esign' && (item.status === 'approved' || item.status === 'applied');
  const hasEsignApproved = useMemo(
    () => changeOrders.some((item) => isApprovedViaEsign(item)),
    [changeOrders],
  );
  const safeVerifyUrl =
    esignAcceptance &&
    esignAcceptance.kind === 'verify' &&
    esignAcceptance.url.startsWith('/-/sign/') &&
    !esignAcceptance.url.includes('..') &&
    !esignAcceptance.url.includes('//')
      ? esignAcceptance.url
      : null;

  const activeTokenRef = useRef(token);
  activeTokenRef.current = token;
  const mountedRef = useRef(true);
  const inFlightIdsRef = useRef<Set<string>>(new Set());

  const [signerName, setSignerName] = useState(defaultSignerName);
  const [notesById, setNotesById] = useState<Record<string, string>>({});
  const [submittingIds, setSubmittingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [errorsById, setErrorsById] = useState<Record<string, string>>({});
  const [successById, setSuccessById] = useState<Record<string, string>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setSignerName(defaultSignerName);
  }, [defaultSignerName]);

  useEffect(() => {
    inFlightIdsRef.current.clear();
    setSubmittingIds(new Set());
    setNotesById({});
    setErrorsById({});
    setSuccessById({});
  }, [token]);

  if (changeOrders.length === 0) return null;

  const setItemError = (changeOrderId: string, message: string | null) => {
    setErrorsById((prev) => {
      if (message === null) {
        if (!(changeOrderId in prev)) return prev;
        const next = { ...prev };
        delete next[changeOrderId];
        return next;
      }
      return { ...prev, [changeOrderId]: message };
    });
  };

  const setItemSuccess = (changeOrderId: string, message: string | null) => {
    setSuccessById((prev) => {
      if (message === null) {
        if (!(changeOrderId in prev)) return prev;
        const next = { ...prev };
        delete next[changeOrderId];
        return next;
      }
      return { ...prev, [changeOrderId]: message };
    });
  };

  const handleDecide = async (item: ProjectPortalPublicChangeOrder, decision: ProjectChangeOrderDecision) => {
    if (item.status !== 'sent') return;
    if (inFlightIdsRef.current.has(item.id)) return;

    const trimmedName = signerName.trim();
    if (!trimmedName) {
      setItemSuccess(item.id, null);
      setItemError(item.id, t('errors.nameRequired'));
      return;
    }

    const capturedToken = token;
    inFlightIdsRef.current.add(item.id);
    setSubmittingIds((prev) => new Set(prev).add(item.id));
    setItemError(item.id, null);
    setItemSuccess(item.id, null);

    try {
      const result = await decidePortalChangeOrder(
        {
          token: capturedToken,
          changeOrderId: item.id,
          decision,
          decidedByName: trimmedName,
          decisionNote: notesById[item.id] ?? null,
        },
        doFetch,
      );

      if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;

      if (result.kind === 'ok') {
        setNotesById((prev) => {
          if (!(item.id in prev)) return prev;
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
        setItemSuccess(
          item.id,
          decision === 'approved'
            ? t('approvedSuccess', { code: item.code })
            : t('declinedSuccess', { code: item.code }),
        );
        onDecided?.(result.changeOrder);
        return;
      }

      if (result.kind === 'otpRequired') {
        setItemError(item.id, t('errors.otpRequired'));
        onOtpRequired?.();
        return;
      }
      if (result.kind === 'invalidLink') {
        setItemError(item.id, t('errors.invalidLink'));
        onInvalidLink?.();
        return;
      }
      if (result.kind === 'conflict') {
        setItemError(item.id, t('errors.alreadyDecided'));
        onRefresh?.();
        return;
      }
      if (result.kind === 'rateLimited') {
        setItemError(item.id, t('errors.rateLimited'));
        return;
      }
      setItemError(
        item.id,
        publicErrorMessage(result.code ? { code: result.code } : null, t('errors.submitFailed')),
      );
    } catch (err) {
      if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;
      setItemError(item.id, publicErrorMessage(err, t('errors.submitFailed')));
    } finally {
      inFlightIdsRef.current.delete(item.id);
      if (mountedRef.current && activeTokenRef.current === capturedToken) {
        setSubmittingIds((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      }
    }
  };

  return (
    <section
      className="space-y-3"
      aria-label={t('heading')}
      data-testid="portal-change-orders-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-xs font-semibold text-muted-foreground">{t('heading')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5" data-testid="portal-change-orders-summary">
          <Badge variant="outline" className="tabular-nums">
            {t('summary.total', { count: summary.total })}
          </Badge>
          {summary.pending > 0 && (
            <Badge variant="warning" className="tabular-nums">
              {t('summary.pending', { count: summary.pending })}
            </Badge>
          )}
          {summary.approved > 0 && (
            <Badge variant="success" className="tabular-nums">
              {t('summary.approved', { count: summary.approved })}
            </Badge>
          )}
          {summary.declined > 0 && (
            <Badge variant="destructive" className="tabular-nums">
              {t('summary.declined', { count: summary.declined })}
            </Badge>
          )}
        </div>
      </div>

      {summary.pending > 0 && (
        <div className="space-y-1.5 rounded-lg border border-border bg-card p-3.5">
          <Label htmlFor={signerInputId} className="text-xs font-medium text-foreground">
            {t('signerNameLabel')}
          </Label>
          <Input
            id={signerInputId}
            value={signerName}
            maxLength={PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX}
            placeholder={t('signerNamePlaceholder')}
            onChange={(event) => {
              const next = event.target.value;
              setSignerName(next);
              onSignerNameChange?.(next);
            }}
            data-testid="portal-change-orders-signer-name"
          />
        </div>
      )}

      <ul className="space-y-3" data-testid="portal-change-orders-list">
        {changeOrders.map((item) => {
          const isPending = item.status === 'sent';
          const isSubmitting = submittingIds.has(item.id);
          const itemError = errorsById[item.id] ?? null;
          const itemSuccess = successById[item.id] ?? null;
          const amountDec = money(item.amountDelta);
          const hasNonZeroAmount = amountDec.isFinite() && !amountDec.isZero();
          const noteInputId = `portal-co-note-${item.id}`;

          return (
            <li key={item.id} data-testid={`portal-change-order-item-${item.id}`}>
              <Card>
                <CardContent className="space-y-3 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline" className="font-mono text-xs">
                          {item.code}
                        </Badge>
                        <p className="text-sm font-medium text-foreground">{item.title}</p>
                      </div>
                      {item.description && (
                        <p className="whitespace-pre-wrap text-xs text-muted-foreground">{item.description}</p>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant={changeOrderPortalStatusVariant(item.status)}
                        data-testid={`portal-change-order-status-${item.id}`}
                      >
                        {t(`status.${item.status}`)}
                      </Badge>
                      {isApprovedViaEsign(item) && (
                        <Badge
                          variant="success"
                          data-testid={`portal-change-order-esign-badge-${item.id}`}
                        >
                          {t('approvedViaEsignBadge')}
                        </Badge>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 font-medium tabular-nums text-foreground"
                      data-testid={`portal-change-order-amount-${item.id}`}
                    >
                      <span className="text-muted-foreground">{t('amountDeltaLabel')}:</span>
                      <span>
                        {hasNonZeroAmount
                          ? `${formatSignedAmountWithPlus(item.amountDelta, locale)} ${item.currency}`
                          : `0 ${item.currency}`}
                      </span>
                    </span>
                    {item.hoursDeltaMinutes !== 0 && (
                      <span
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 font-medium tabular-nums text-foreground"
                        data-testid={`portal-change-order-hours-${item.id}`}
                      >
                        <span className="text-muted-foreground">{t('hoursDeltaLabel')}:</span>
                        <span>
                          {t('hoursValue', { value: formatSignedHoursDelta(item.hoursDeltaMinutes, locale) })}
                        </span>
                      </span>
                    )}
                    {item.scheduleDeltaDays !== 0 && (
                      <span
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 font-medium tabular-nums text-foreground"
                        data-testid={`portal-change-order-schedule-${item.id}`}
                      >
                        <span className="text-muted-foreground">{t('scheduleDeltaLabel')}:</span>
                        <span>{t('daysValue', { value: formatSignedDaysDelta(item.scheduleDeltaDays) })}</span>
                      </span>
                    )}
                  </div>

                  {isPending ? (
                    <div className="space-y-3 border-t border-border pt-3">
                      <div className="space-y-1.5">
                        <Label htmlFor={noteInputId} className="text-xs text-muted-foreground">
                          {t('noteLabel')}
                        </Label>
                        <Textarea
                          id={noteInputId}
                          rows={2}
                          value={notesById[item.id] ?? ''}
                          maxLength={PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX}
                          placeholder={t('notePlaceholder')}
                          disabled={isSubmitting}
                          onChange={(event) => {
                            const val = event.target.value;
                            setNotesById((prev) => ({ ...prev, [item.id]: val }));
                          }}
                          data-testid={`portal-change-order-note-${item.id}`}
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          className="min-h-11"
                          disabled={isSubmitting}
                          onClick={() => void handleDecide(item, 'approved')}
                          data-testid={`portal-change-order-approve-${item.id}`}
                        >
                          <ProjectIcon name="check" className="mr-1.5 size-4" />
                          {isSubmitting ? t('submittingBtn') : t('approveBtn')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          disabled={isSubmitting}
                          onClick={() => void handleDecide(item, 'declined')}
                          data-testid={`portal-change-order-decline-${item.id}`}
                        >
                          <ProjectIcon name="remove" className="mr-1.5 size-4" />
                          {isSubmitting ? t('submittingBtn') : t('declineBtn')}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-1 border-t border-border pt-2.5 text-xs text-muted-foreground">
                      {item.decidedByName && (
                        <p data-testid={`portal-change-order-decided-meta-${item.id}`}>
                          {item.decidedAt
                            ? t('decidedByOn', { name: item.decidedByName, date: formatDay(item.decidedAt) })
                            : t('decidedByOnly', { name: item.decidedByName })}
                        </p>
                      )}
                      {item.decisionNote && (
                        <p className="whitespace-pre-wrap text-foreground">
                          <span className="font-medium text-muted-foreground">{t('decisionNoteLabel')}: </span>
                          {item.decisionNote}
                        </p>
                      )}
                    </div>
                  )}

                  {itemError && (
                    <div data-testid={`portal-change-order-error-${item.id}`}>
                      <ErrorText>{itemError}</ErrorText>
                    </div>
                  )}
                  {itemSuccess && (
                    <p
                      role="status"
                      className="text-xs font-medium text-success"
                      data-testid={`portal-change-order-success-${item.id}`}
                    >
                      {itemSuccess}
                    </p>
                  )}
                </CardContent>
              </Card>
            </li>
          );
        })}
      </ul>

      {hasEsignApproved && safeVerifyUrl && esignAcceptance && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3"
          data-testid="portal-change-orders-esign-verify-bar"
        >
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">
            {t('verifyProjectCertificateHint', { title: esignAcceptance.title })}
          </p>
          <a
            href={safeVerifyUrl}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
            className={buttonVariants({ size: 'sm', variant: 'outline', className: 'min-h-11 shrink-0' })}
            data-testid="portal-change-orders-esign-verify-link"
          >
            {t('verifyCertificateBtn')}
          </a>
        </div>
      )}
    </section>
  );
}
