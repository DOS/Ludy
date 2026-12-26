// SPDX-License-Identifier: AGPL-3.0-only
// A sent quote's page (#2694, docs/plan/crm-quotes.md Q2): /-/quote#<token>, opened from a link the seller sent, with no account. It shows one quote in Vietnamese
// with the seller's letterhead, the buyer as they were when the quote was sent, the lines, the totals, the notes and the terms, and prints on A4 (the browser's
// "Save as PDF" is the PDF until the server one of Q3). The token stays after the # and goes to the API in a POST body only. Every text is shown as text.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  isSafeHttpsUrl,
  QUOTE_ACCEPTED_BY_NAME_MAX,
  QUOTE_ACCEPTED_NOTE_MAX,
  QUOTE_CUSTOMER_RESPONSE_NOTE_MAX,
  QUOTE_DECLINE_REASON_CODES,
  vietnamToday,
  type QuoteCustomerResponseAction,
  type QuoteDeclineReasonCode,
  type QuoteDocument,
  type QuotePublicAcceptResult,
  type QuotePublicDeclineResult,
} from '@ludy/kernel-contract';
import { Decimal, money as decMoney, sumLineTotals } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, Field, isEmailAddress, Logo, ScreenTitle, Spinner } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiUrl } from '../lib/api-base.ts';
import { errorMessage, queryClient } from '../lib/api.ts';
import { apiErrorFromResponse } from '../lib/errors.ts';
import { usePrintInLight } from '../lib/print.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { quoteTokenOfHash, subscribeToHash } from '../lib/quote-hash.ts';
import { copyTextToClipboard, SIGN_PAGE_PATH, SIGN_TOKEN_PATTERN } from '../lib/sign-hash.ts';

async function load(token: string): Promise<QuoteDocument | null> {
  const res = await fetch(apiUrl('/api/quote/view'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }), credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (res.status === 404) return null;
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as QuoteDocument;
}

async function submitSelfAccept(
  input: { token: string; selectedLineNos: number[]; acceptedByName: string; acceptedNote: string | null },
  idempotencyKey: string,
): Promise<QuotePublicAcceptResult> {
  const res = await fetch(apiUrl('/api/quote/accept'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
    body: JSON.stringify(input),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as QuotePublicAcceptResult;
}

async function submitPublicDecline(
  input: { token: string; action: QuoteCustomerResponseAction; reasonCode: QuoteDeclineReasonCode; note: string | null },
  idempotencyKey: string,
): Promise<QuotePublicDeclineResult> {
  const res = await fetch(apiUrl('/api/quote/decline'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
    body: JSON.stringify(input),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as QuotePublicDeclineResult;
}

function defaultSelectedLines(lines: QuoteDocument['lines']): number[] {
  return lines.filter((l) => l.kind === 'item' && l.selected !== false).map((l) => l.lineNo);
}

// The logo of the letterhead (#2814), asked for apart by the same token in a POST body (never the URL) and shown from an object URL; null when there is none or it cannot be read,
// and the page is the same without it.
async function loadLogo(token: string): Promise<Blob | null> {
  // A 404 is the answer "no logo for this link" and is kept; a network failure, 429 or 5xx throws, so it is not cached as "no logo" and the next visit asks again.
  const res = await fetch(apiUrl('/api/quote/logo'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }), credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`quote logo: ${res.status}`);
  const blob = await res.blob();
  return blob.type === 'image/png' || blob.type === 'image/jpeg' ? blob : null;
}

function useLogoUrl(token: string | null, wanted: boolean): string | null {
  const logo = useQuery({ queryKey: ['quote-logo', token], queryFn: () => loadLogo(token as string), enabled: token !== null && wanted, retry: false, staleTime: Infinity });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!logo.data) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(logo.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [logo.data]);
  return wanted ? url : null;
}

// A line's quantity without trailing zeros of the six decimals the column keeps.
const plain = (value: string | null): string => (value === null ? '' : value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value);

// The seller's phone as a link that dials (#3644). Only a text that is wholly a phone number (digits, a leading plus, spaces, dots, dashes, brackets) becomes one; "028 3829 1234 ext 12"
// stays text, because stripping the words would dial another number.
const dialOf = (phone: string): string | null => {
  const text = phone.trim();
  if (!/^\+?[\d\s.()-]+$/.test(text)) return null;
  const digits = text.replace(/[^\d+]/g, '');
  return /^\+?\d{6,15}$/.test(digits) ? digits : null;
};
// A Vietnamese mobile number, the kind a Zalo account is opened with: "0912345678" or "+84912345678" as "0912345678".
const zaloOf = (phone: string): string | null => {
  const digits = dialOf(phone)?.replace(/^\+84/, '0') ?? null;
  return digits !== null && /^0[35789]\d{8}$/.test(digits) ? digits : null;
};
// An address safe to put after "mailto:" as it is: no character with a meaning of its own in a URL (a "?bcc=" would add a header).
const mailOf = (email: string): string | null => {
  const text = email.trim();
  return isEmailAddress(text) && /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(text) ? text : null;
};
// The server sends the percent as numeric text ("0", "0.00", "5.50"): none when it is zero in any spelling.
const hasPercent = (value: string): boolean => !/^0*(\.0*)?$/.test(value);
const contactLink = 'text-foreground underline underline-offset-4 print:no-underline';
function hasUnsafeBridgeChar(value: string): boolean {
  if (/[\s\\]/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates a quote-to-sign bridge URL strictly as a same-origin `/-/sign` or `/#/sign` path (#13136).
 * Rejects external origins, protocol-relative URLs, query strings (no query token leaks), malformed tokens,
 * backslashes, whitespace, and control characters.
 */
export function resolveSafeQuoteSignBridgeUrl(
  raw: unknown,
  opts?: { currentOrigin?: string | null | undefined },
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || hasUnsafeBridgeChar(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;

  const currentOrigin =
    opts?.currentOrigin !== undefined
      ? opts.currentOrigin
      : typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : null;

  let candidate = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    if (!currentOrigin) return null;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      if (parsed.origin !== currentOrigin) return null;
      if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '') return null;
      candidate = `${parsed.pathname}${parsed.hash}`;
    } catch {
      return null;
    }
  }

  if (candidate.includes('?')) return null;

  if (candidate.startsWith(`${SIGN_PAGE_PATH}#`)) {
    const token = candidate.slice(SIGN_PAGE_PATH.length + 1);
    return SIGN_TOKEN_PATTERN.test(token) ? `${SIGN_PAGE_PATH}#${token}` : null;
  }
  if (candidate.startsWith('/#/sign#')) {
    const token = candidate.slice('/#/sign#'.length);
    return SIGN_TOKEN_PATTERN.test(token) ? `${SIGN_PAGE_PATH}#${token}` : null;
  }
  return null;
}

/** Extracts a validated linked signing ceremony bridge URL from a quote document payload, or null when absent/unsafe. */
export function extractQuoteLinkedSignBridgeUrl(
  doc: unknown,
  opts?: { currentOrigin?: string | null | undefined },
): string | null {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return null;
  const obj = doc as Record<string, unknown>;
  return resolveSafeQuoteSignBridgeUrl(obj.linkedSignUrl, opts);
}

export function QuoteDocumentPage() {
  // The token follows the address: a hash-only change in this tab shows the other quote and remounts with fresh per-quote state.
  const token = useSyncExternalStore(subscribeToHash, quoteTokenOfHash, quoteTokenOfHash);
  return <QuoteDocumentView key={token ?? 'empty'} token={token} />;
}

function QuoteDocumentView({ token }: { token: string | null }) {
  const t = useTranslations('quoteDocument');
  const f = useFormat();
  const page = useQuery({ queryKey: ['quote-document', token], queryFn: () => load(token as string), enabled: token !== null, retry: false });
  usePrintInLight();
  const doc = page.data;
  const logoUrl = useLogoUrl(token, doc?.hasLogo === true);
  const loading = token !== null && page.isLoading;
  const [copyStatus, setCopyStatus] = useState('');
  const [selectedOverride, setSelectedOverride] = useState<{ key: string; lineNos: number[] } | null>(null);
  const [acceptedByName, setAcceptedByName] = useState('');
  const [acceptedNote, setAcceptedNote] = useState('');
  const [nameMissing, setNameMissing] = useState(false);
  const [confirmed, setConfirmed] = useState<QuotePublicAcceptResult | null>(null);
  const [submitKey] = useState(() => (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `qa_${Date.now()}`));
  const [responseOpen, setResponseOpen] = useState(false);
  const [responseAction, setResponseAction] = useState<QuoteCustomerResponseAction>('request_revision');
  const [responseReason, setResponseReason] = useState<QuoteDeclineReasonCode>('price');
  const [responseNote, setResponseNote] = useState('');
  const [responded, setResponded] = useState<QuotePublicDeclineResult | null>(null);
  const [responseKey] = useState(() => (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `qd_${Date.now()}`));
  const quoteCurrency = doc?.currency ?? 'VND';
  const isGlobalPack = doc?.localizationPack === 'global';
  const money = (value: string) => f.money(value, quoteCurrency);
  const pc = doc?.paymentCollection ?? null;
  const pcQrSvg = pc && pc.status === 'pending' && pc.qrData ? safeQrSvgPath(pc.qrData, 2) : null;
  const pcPayUrl = pc && pc.status === 'pending' && isSafeHttpsUrl(pc.paymentUrl) ? pc.paymentUrl : null;
  const vietQr = doc?.vietQr ?? null;
  const vietQrSvg = vietQr && vietQr.status === 'pending' && vietQr.qrData ? safeQrSvgPath(vietQr.qrData, 2) : null;
  const handleCopyVa = async (va: string) => {
    const ok = await copyTextToClipboard(va);
    setCopyStatus(ok ? t('paymentCollection.copiedVaStatus') : t('paymentCollection.copyFailedStatus'));
  };
  const handleCopyVietQrField = async (value: string, field: 'account' | 'code') => {
    const ok = await copyTextToClipboard(value);
    setCopyStatus(
      ok
        ? t(field === 'account' ? 'vietQr.copiedAccountStatus' : 'vietQr.copiedCodeStatus')
        : t('vietQr.copyFailedStatus'),
    );
  };
  // Discount and tax columns only when some line has one (#3644); the text lines span what is left.
  const items = (doc?.lines ?? []).filter((l) => l.kind === 'item');
  const hasDiscount = items.some((l) => hasPercent(l.discountPercent));
  const hasOptional = items.some((l) => l.optional === true);
  const activeResponseAction = responded?.action ?? doc?.customerResponseAction ?? null;
  const activeResponseReason = responded?.reasonCode ?? doc?.customerResponseReasonCode ?? null;
  const activeResponseNote = responded ? responded.note : (doc?.customerResponseNote ?? null);
  const activeResponseAt = responded?.respondedAt ?? doc?.customerResponseAt ?? null;
  const hasCustomerResponse = activeResponseAction !== null && doc?.status !== 'accepted';
  const signBridgeUrl = doc?.status === 'accepted' ? extractQuoteLinkedSignBridgeUrl(doc) : null;
  const canSelfAccept = Boolean(doc && doc.status === 'sent' && !doc.expired && doc.canSelfAccept !== false && !confirmed && !hasCustomerResponse);
  const canRespond = Boolean(
    canSelfAccept &&
      doc?.canRespond !== false &&
      doc?.paymentStatus !== 'paid' &&
      doc?.paymentStatus !== 'proposed',
  );
  const docKey = doc ? `${token ?? ''}:${doc.number}:${doc.revision}:${doc.status}` : '';
  const selectedLineNos =
    canSelfAccept && selectedOverride && selectedOverride.key === docKey
      ? selectedOverride.lineNos
      : doc
        ? defaultSelectedLines(doc.lines)
        : [];
  const selectedSet = new Set(selectedLineNos);
  const toggleOptionalLine = (lineNo: number) => {
    if (!canSelfAccept) return;
    const next = new Set(selectedSet);
    if (next.has(lineNo)) next.delete(lineNo);
    else next.add(lineNo);
    setSelectedOverride({ key: docKey, lineNos: [...next].sort((a, b) => a - b) });
  };
  // Live totals recalculated strictly via decimal.js (@ludy/l10n-vn) over selected item lines only (zero JS float math),
  // mirroring ludy_crm.quote_link_accept for optional-line promo recalculation and minOrderAmount checks.
  const displayTotals = (() => {
    if (!doc) {
      return { subtotal: '0', vatAmount: '0', promoDiscountAmount: '0', total: '0', promoMinOrderNotMet: false };
    }
    const basePromoDiscount = doc.promoDiscountAmount ?? '0';
    if (!canSelfAccept || !hasOptional) {
      return {
        subtotal: doc.subtotal,
        vatAmount: doc.vatAmount,
        promoDiscountAmount: basePromoDiscount,
        total: doc.total,
        promoMinOrderNotMet: false,
      };
    }
    const raw = sumLineTotals(items.filter((l) => selectedSet.has(l.lineNo)).map((l) => ({ amount: l.amount, vatAmount: l.vatAmount })));
    const subDec = decMoney(raw.subtotal);
    const vatDec = decMoney(raw.vatAmount);
    if (!doc.promoCode) {
      return { subtotal: raw.subtotal, vatAmount: raw.vatAmount, promoDiscountAmount: '0', total: raw.total, promoMinOrderNotMet: false };
    }
    if (subDec.equals(decMoney(doc.subtotal))) {
      const discDec = Decimal.min(decMoney(basePromoDiscount), subDec);
      const netDec = subDec.plus(vatDec).minus(discDec);
      return {
        subtotal: raw.subtotal,
        vatAmount: raw.vatAmount,
        promoDiscountAmount: discDec.toFixed(),
        total: netDec.greaterThan(0) ? netDec.toFixed() : '0',
        promoMinOrderNotMet: false,
      };
    }
    const terms = doc.promoTerms ?? null;
    if (terms?.minOrderAmount && subDec.lessThan(decMoney(terms.minOrderAmount))) {
      return {
        subtotal: raw.subtotal,
        vatAmount: raw.vatAmount,
        promoDiscountAmount: '0',
        total: raw.total,
        promoMinOrderNotMet: true,
      };
    }
    const minorUnits = CURRENCY_MINOR_UNITS[quoteCurrency as keyof typeof CURRENCY_MINOR_UNITS] ?? (quoteCurrency === 'VND' ? 0 : 2);
    let discDec = decMoney(basePromoDiscount);
    if (terms) {
      discDec =
        terms.discountKind === 'percent'
          ? subDec.times(decMoney(terms.discountValue)).div(100).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP)
          : decMoney(terms.discountValue).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
      if (terms.maxDiscountAmount) {
        discDec = Decimal.min(discDec, decMoney(terms.maxDiscountAmount).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP));
      }
    }
    discDec = Decimal.min(discDec, subDec);
    if (discDec.lessThan(0)) discDec = new Decimal(0);
    const netDec = subDec.plus(vatDec).minus(discDec);
    return {
      subtotal: raw.subtotal,
      vatAmount: raw.vatAmount,
      promoDiscountAmount: discDec.toFixed(),
      total: netDec.greaterThan(0) ? netDec.toFixed() : '0',
      promoMinOrderNotMet: false,
    };
  })();
  const hasPromoDiscount = decMoney(displayTotals.promoDiscountAmount).greaterThan(0);
  const hasPositiveVatAmount = !decMoney(displayTotals.vatAmount).isZero();
  const hasVat = isGlobalPack
    ? hasPositiveVatAmount || items.some((l) => l.vatRate !== null && l.vatRate !== '0%' && l.vatRate !== 'KCT' && l.vatRate !== 'KKKNT')
    : items.some((l) => l.vatRate !== null);
  const showVatTotalRow = !isGlobalPack || hasVat || hasPositiveVatAmount;
  const hasPositiveSelection = decMoney(displayTotals.total).greaterThan(0);
  const rawGiftCardApplied = decMoney(doc?.giftCardAppliedAmount ?? '0');
  const displayTotalDec = decMoney(displayTotals.total);
  const appliedGiftCardDec = rawGiftCardApplied.greaterThan(0)
    ? Decimal.min(rawGiftCardApplied, displayTotalDec)
    : new Decimal(0);
  const hasGiftCardCredit = appliedGiftCardDec.greaterThan(0);
  const amountDueDec = Decimal.max(displayTotalDec.minus(appliedGiftCardDec), new Decimal(0));
  const pendingPcMatchesTotal =
    pc?.status !== 'pending' ||
    (amountDueDec.greaterThan(0) &&
      amountDueDec.equals(decMoney(pc.amount)) &&
      (pc.currency ?? 'VND').trim().toUpperCase() === quoteCurrency.trim().toUpperCase());
  const showPaymentCollection = Boolean(
    pc && (pc.status === 'paid' || (doc?.status !== 'declined' && !hasCustomerResponse)) && pendingPcMatchesTotal,
  );
  const isVndQuote = quoteCurrency.trim().toUpperCase() === 'VND';
  const pendingVietQrMatchesTotal =
    vietQr?.status !== 'pending' ||
    (isVndQuote && vietQr.currency === 'VND' && amountDueDec.greaterThan(0) && amountDueDec.equals(decMoney(vietQr.amount)));
  const showVietQr = Boolean(
    !showPaymentCollection &&
      isVndQuote &&
      vietQr &&
      (vietQr.status === 'paid' || (doc?.status !== 'declined' && !hasCustomerResponse)) &&
      pendingVietQrMatchesTotal &&
      (vietQr.status === 'paid' || (vietQrSvg && vietQrSvg.ok)),
  );

  const acceptMutation = useMutation({
    mutationFn: (payload: { token: string; selectedLineNos: number[]; acceptedByName: string; acceptedNote: string | null }) =>
      submitSelfAccept(payload, submitKey),
    onSuccess: (result) => {
      setConfirmed(result);
      if (token && doc) {
        const locked = new Set(result.selectedLineNos);
        queryClient.setQueryData<QuoteDocument>(['quote-document', token], {
          ...doc,
          status: 'accepted',
          canSelfAccept: false,
          subtotal: result.subtotal,
          vatAmount: result.vatAmount,
          total: result.total,
          acceptedByName: result.acceptedByName,
          acceptedNote: result.acceptedNote,
          acceptedAt: result.acceptedAt,
          lines: doc.lines.map((l) => ({ ...l, selected: l.kind === 'text' || locked.has(l.lineNo) })),
        });
        void queryClient.invalidateQueries({ queryKey: ['quote-document', token] });
      }
    },
  });

  const handleSelfAcceptSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!token || !canSelfAccept) return;
    const trimmedName = acceptedByName.trim();
    if (!trimmedName) {
      setNameMissing(true);
      return;
    }
    setNameMissing(false);
    if (!hasPositiveSelection) return;
    acceptMutation.mutate({
      token,
      selectedLineNos,
      acceptedByName: trimmedName,
      acceptedNote: acceptedNote.trim() || null,
    });
  };

  const declineMutation = useMutation({
    mutationFn: (payload: {
      token: string;
      action: QuoteCustomerResponseAction;
      reasonCode: QuoteDeclineReasonCode;
      note: string | null;
    }) => submitPublicDecline(payload, responseKey),
    onSuccess: (result) => {
      setResponded(result);
      setResponseOpen(false);
      if (token && doc) {
        queryClient.setQueryData<QuoteDocument>(['quote-document', token], {
          ...doc,
          status: result.status,
          canSelfAccept: false,
          canRespond: false,
          customerResponseAction: result.action,
          customerResponseReasonCode: result.reasonCode,
          customerResponseNote: result.note,
          customerResponseAt: result.respondedAt,
          paymentCollection: doc.paymentCollection?.status === 'paid' ? doc.paymentCollection : undefined,
          vietQr: doc.vietQr?.status === 'paid' ? doc.vietQr : undefined,
        });
      }
    },
  });

  const handleResponseSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!token || !canRespond) return;
    declineMutation.mutate({
      token,
      action: responseAction,
      reasonCode: responseReason,
      note: responseNote.trim() || null,
    });
  };
  // "2 gói × 1.500.000": the quantity with its unit, times the full-precision unit price (up to 8 decimals), whichever of them the line has.
  const sum = (l: QuoteDocument['lines'][number]): string =>
    [[plain(l.quantity), l.unit ?? ''].filter(Boolean).join(' '), l.unitPrice === null ? '' : f.decimal(plain(l.unitPrice), 8)].filter(Boolean).join(' × ');
  const columns = 6 + (hasDiscount ? 1 : 0) + (hasVat ? 1 : 0);
  return (
    <main className="mx-auto max-w-3xl space-y-6 px-4 py-6 print:max-w-none print:p-0" data-testid="quote-document">
      {/* The tab says which quote this is (#3644); the seller's letterhead comes first on the page, the app's mark is a small footer. */}
      <ScreenTitle name={doc ? t('title', { number: doc.number }) : t('heading')} />
      {doc && (
        <div className="flex justify-end print:hidden">
          <Button variant="outline" size="sm" onClick={() => window.print()}>
            {t('print')}
          </Button>
        </div>
      )}
      {loading && <Spinner />}
      {token === null || (!loading && !doc && !page.error) ? (
        // A link that does not open says what to do next: the customer cannot fix it, the sender can.
        <div className="space-y-1 rounded-md border border-border p-6 text-sm text-muted-foreground" data-testid="quote-invalid">
          <p>{t('invalid')}</p>
          <p className="text-foreground">{t('invalidNext')}</p>
        </div>
      ) : null}
      {page.error && !doc && <ErrorText>{errorMessage(page.error)}</ErrorText>}
      {doc && (
        <article className="space-y-6 text-sm" aria-label={t('title', { number: doc.number })}>
          <header className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 space-y-0.5 break-words">
              {logoUrl && <img src={logoUrl} alt="" className="mb-2 max-h-16 w-auto max-w-48 object-contain" data-testid="quote-logo" />}
              <h1 className="text-lg font-semibold text-foreground">{doc.seller.name}</h1>
              {doc.seller.taxCode && <p className="text-muted-foreground">{t('taxCode', { code: doc.seller.taxCode })}</p>}
              {doc.seller.address && <p className="text-muted-foreground">{doc.seller.address}</p>}
              {doc.seller.phone && (
                <p className="text-muted-foreground">
                  {t('phoneLabel')}{' '}
                  {dialOf(doc.seller.phone) ? (
                    <a href={`tel:${dialOf(doc.seller.phone)}`} className={contactLink}>
                      {doc.seller.phone}
                    </a>
                  ) : (
                    doc.seller.phone
                  )}
                </p>
              )}
              {doc.seller.email && (
                <p className="break-all text-muted-foreground">
                  {mailOf(doc.seller.email) ? (
                    <a href={`mailto:${mailOf(doc.seller.email)}`} className={contactLink}>
                      {doc.seller.email}
                    </a>
                  ) : (
                    doc.seller.email
                  )}
                </p>
              )}
            </div>
            <div className="space-y-0.5 sm:text-right print:text-right">
              {/* Capitals kept: the title of a printed quote, two words, as Vietnamese practice sets a formal document title (#6147). */}
              <h2 className="text-xl font-semibold uppercase tracking-wide text-foreground">{t('heading')}</h2>
              <p className="tabular-nums text-muted-foreground">{t('number', { number: doc.revision > 1 ? `${doc.number}-R${doc.revision}` : doc.number })}</p>
              <p className="text-muted-foreground">{t('sentOn', { date: f.date(vietnamToday(new Date(doc.sentAt))) })}</p>
              <p className={doc.expired ? 'font-medium text-destructive' : 'text-muted-foreground'}>
                {doc.expired ? t('expired', { date: f.date(doc.validUntil) }) : t('validUntil', { date: f.date(doc.validUntil) })}
              </p>
              {doc.status === 'accepted' && <p className="font-medium text-foreground">{t('accepted')}</p>}
              {doc.status === 'declined' && <p className="font-medium text-foreground">{t('declined')}</p>}
              {doc.status === 'sent' && activeResponseAction === 'request_revision' && (
                <p className="font-medium text-foreground" data-testid="quote-revision-requested-header">
                  {t('revisionRequested')}
                </p>
              )}
              {doc.paymentStatus === 'paid' && !showPaymentCollection && !showVietQr && (
                <p className="font-medium text-foreground" data-testid="quote-paid-header">
                  {doc.paymentPaidAt
                    ? t('vietQr.paidOn', { date: f.date(vietnamToday(new Date(doc.paymentPaidAt))) })
                    : t('vietQr.paidBadge')}
                </p>
              )}
            </div>
          </header>

          <section className="space-y-0.5 break-words rounded-md border border-border p-4 print:break-inside-avoid">
            {/* Capitals kept here, on the table head and on the notes, terms and bank captions below: each is one or two words (#6147). */}
            <h3 className="text-xs font-medium uppercase text-muted-foreground">{t('buyer')}</h3>
            <p className="font-medium text-foreground">{doc.buyer.name}</p>
            {doc.buyer.taxCode && <p className="text-muted-foreground">{t('taxCode', { code: doc.buyer.taxCode })}</p>}
            {doc.buyer.address && <p className="text-muted-foreground">{doc.buyer.address}</p>}
          </section>

          {canSelfAccept && hasOptional && (
            <p className="text-xs text-muted-foreground print:hidden" data-testid="quote-optional-hint">
              {t('optional.hint')}
            </p>
          )}
          {/* Eight columns do not fit a phone, where most customers open the link from Zalo (#3644): from `sm` up and in print the table stays, below it each line is a card
              (name, quantity times price, amount at the right). The table comes first in the page, the cards after it. A discount or tax column shows only when a line has one. */}
          <div className="hidden overflow-x-auto sm:block print:block">
            <table className="w-full border-collapse text-left" aria-label={t('lines')}>
              <thead>
                <tr className="border-b-2 border-border text-xs uppercase text-muted-foreground">
                  <th className="py-2 pr-2 font-medium">{t('columns.no')}</th>
                  <th className="py-2 pr-2 font-medium">{t('columns.description')}</th>
                  <th className="py-2 pr-2 text-right font-medium">{t('columns.quantity')}</th>
                  <th className="py-2 pr-2 font-medium">{t('columns.unit')}</th>
                  <th className="py-2 pr-2 text-right font-medium">
                    {quoteCurrency === 'VND' ? t('columns.unitPrice') : `${t('columns.unitPrice')} (${quoteCurrency})`}
                  </th>
                  {hasDiscount && <th className="py-2 pr-2 text-right font-medium">{t('columns.discount')}</th>}
                  {hasVat && <th className="py-2 pr-2 text-right font-medium">{t('columns.vat')}</th>}
                  <th className="py-2 text-right font-medium">{t('columns.amount')}</th>
                </tr>
              </thead>
              <tbody>
                {doc.lines.map((l) => {
                  const isSelected = l.kind === 'text' || selectedSet.has(l.lineNo);
                  return l.kind === 'text' ? (
                    <tr key={l.lineNo} className="border-b border-border">
                      <td className="py-2 pr-2 align-top tabular-nums">{l.lineNo}</td>
                      <td colSpan={columns - 1} className="py-2 italic text-muted-foreground break-words whitespace-pre-line">
                        {l.description}
                      </td>
                    </tr>
                  ) : (
                    <tr key={l.lineNo} className={`border-b border-border print:break-inside-avoid ${!isSelected ? 'text-muted-foreground opacity-60' : ''}`}>
                      <td className="py-2 pr-2 align-top tabular-nums">{l.lineNo}</td>
                      <td className="py-2 pr-2 align-top break-words">
                        {l.optional ? (
                          canSelfAccept ? (
                            <label className="inline-flex min-h-11 sm:min-h-8 cursor-pointer items-start gap-2">
                              <Checkbox
                                className="mt-1 print:hidden"
                                checked={isSelected}
                                onCheckedChange={() => toggleOptionalLine(l.lineNo)}
                                aria-label={t('optional.toggleAria', { description: l.description })}
                                data-testid={`quote-optional-toggle-${l.lineNo}`}
                              />
                              <span className="space-x-1.5">
                                <span>{l.description}</span>
                                <Badge variant="outline">{t('optional.badge')}</Badge>
                              </span>
                            </label>
                          ) : (
                            <span className="space-x-1.5">
                              <span>{l.description}</span>
                              <Badge variant="outline">{t('optional.badge')}</Badge>
                              <Badge variant={isSelected ? 'secondary' : 'outline'}>
                                {isSelected ? t('optional.selected') : t('optional.notSelected')}
                              </Badge>
                            </span>
                          )
                        ) : (
                          l.description
                        )}
                      </td>
                      <td className="py-2 pr-2 text-right align-top tabular-nums">{plain(l.quantity)}</td>
                      <td className="py-2 pr-2 align-top">{l.unit ?? ''}</td>
                      <td className="py-2 pr-2 text-right align-top tabular-nums">{l.unitPrice === null ? '' : f.decimal(plain(l.unitPrice), 8)}</td>
                      {hasDiscount && <td className="py-2 pr-2 text-right align-top tabular-nums">{hasPercent(l.discountPercent) ? `${plain(l.discountPercent)}%` : ''}</td>}
                      {hasVat && <td className="py-2 pr-2 text-right align-top tabular-nums">{l.vatRate ?? ''}</td>}
                      <td className={`py-2 text-right align-top tabular-nums ${!isSelected ? 'line-through' : ''}`}>{money(l.amount)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <ol role="list" className="divide-y divide-border border-y border-border sm:hidden print:hidden" aria-label={t('lines')} data-testid="quote-line-cards">
            {doc.lines.map((l) => {
              const isSelected = l.kind === 'text' || selectedSet.has(l.lineNo);
              return l.kind === 'text' ? (
                <li key={l.lineNo} className="py-3 italic text-muted-foreground break-words whitespace-pre-line">
                  {l.description}
                </li>
              ) : (
                <li key={l.lineNo} className={`space-y-0.5 py-3 ${!isSelected ? 'opacity-60' : ''}`} data-testid="quote-line-card">
                  <div className="flex items-start justify-between gap-3">
                    {l.optional && canSelfAccept ? (
                      <label className="inline-flex min-h-11 min-w-0 cursor-pointer items-start gap-2">
                        <Checkbox
                          className="mt-1"
                          checked={isSelected}
                          onCheckedChange={() => toggleOptionalLine(l.lineNo)}
                          aria-label={t('optional.toggleAria', { description: l.description })}
                          data-testid={`quote-optional-card-toggle-${l.lineNo}`}
                        />
                        <span className="min-w-0 break-words font-medium text-foreground">
                          <span className="tabular-nums text-muted-foreground">{l.lineNo}.</span> {l.description}{' '}
                          <Badge variant="outline">{t('optional.badge')}</Badge>
                        </span>
                      </label>
                    ) : (
                      <p className="min-w-0 break-words font-medium text-foreground">
                        <span className="tabular-nums text-muted-foreground">{l.lineNo}.</span> {l.description}
                        {l.optional && (
                          <>
                            {' '}
                            <Badge variant="outline">{t('optional.badge')}</Badge>{' '}
                            <Badge variant={isSelected ? 'secondary' : 'outline'}>
                              {isSelected ? t('optional.selected') : t('optional.notSelected')}
                            </Badge>
                          </>
                        )}
                      </p>
                    )}
                    <p className={`shrink-0 font-medium tabular-nums text-foreground ${!isSelected ? 'line-through' : ''}`} data-testid="quote-line-amount">
                      {money(l.amount)}
                    </p>
                  </div>
                  {sum(l) !== '' && <p className="tabular-nums text-muted-foreground">{sum(l)}</p>}
                  {(hasPercent(l.discountPercent) || (hasVat && l.vatRate)) && (
                    <p className="text-xs tabular-nums text-muted-foreground">
                      {[hasPercent(l.discountPercent) ? `${t('columns.discount')} ${plain(l.discountPercent)}%` : '', hasVat && l.vatRate ? `${t('columns.vat')} ${l.vatRate}` : ''].filter(Boolean).join(' · ')}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>

          <dl className="ml-auto grid w-full max-w-xs grid-cols-2 gap-x-4 gap-y-1 tabular-nums print:break-inside-avoid" data-testid="quote-document-totals">
            <dt className="text-muted-foreground">{t('subtotal')}</dt>
            <dd className="text-right">{money(displayTotals.subtotal)}</dd>
            {showVatTotalRow && (
              <>
                <dt className="text-muted-foreground">{t('vatAmount')}</dt>
                <dd className="text-right">{money(displayTotals.vatAmount)}</dd>
              </>
            )}
            {hasPromoDiscount && (
              <>
                <dt className="text-muted-foreground">
                  {t('promoDiscount', { code: doc.promoCode ?? '' })}
                </dt>
                <dd className="text-right" data-testid="quote-document-promo-discount">
                  -{money(displayTotals.promoDiscountAmount)}
                </dd>
              </>
            )}
            <dt className="font-semibold text-foreground">{t('total')}</dt>
            <dd className="text-right font-semibold text-foreground" data-testid="quote-document-grand-total">{money(displayTotals.total)}</dd>
            {hasGiftCardCredit && (
              <>
                <dt className="text-muted-foreground">
                  {t('giftCardCredit')}
                  {doc.giftCardCode ? ` (${doc.giftCardCode})` : ''}
                </dt>
                <dd className="text-right text-success" data-testid="quote-document-gift-card-credit">
                  -{money(appliedGiftCardDec.toFixed())}
                </dd>
                <dt className="border-t border-border pt-1 font-semibold text-foreground">{t('amountDue')}</dt>
                <dd className="border-t border-border pt-1 text-right font-semibold text-foreground" data-testid="quote-document-amount-due">
                  {money(amountDueDec.toFixed())}
                </dd>
              </>
            )}
          </dl>

          {doc.status === 'accepted' && (confirmed || doc.acceptedByName) && (
            <section
              className="space-y-1 rounded-md border border-border bg-muted/40 p-4 print:break-inside-avoid"
              aria-label={t('selfAccept.confirmedTitle')}
              data-testid="quote-self-accepted-banner"
            >
              <h3 className="text-sm font-semibold text-foreground">{t('selfAccept.confirmedTitle')}</h3>
              {confirmed?.orderNumber && (
                <p className="text-sm font-medium text-foreground">{t('selfAccept.confirmedOrder', { number: confirmed.orderNumber })}</p>
              )}
              {(confirmed?.acceptedByName ?? doc.acceptedByName) && (
                <p className="text-sm text-muted-foreground">
                  {t('selfAccept.confirmedBy', { name: (confirmed?.acceptedByName ?? doc.acceptedByName) as string })}
                </p>
              )}
              {(confirmed?.acceptedAt ?? doc.acceptedAt) && (
                <p className="text-sm text-muted-foreground">
                  {t('selfAccept.confirmedAt', { date: f.date(vietnamToday(new Date((confirmed?.acceptedAt ?? doc.acceptedAt) as string))) })}
                </p>
              )}
              {(confirmed?.acceptedNote ?? doc.acceptedNote) && (
                <p className="break-words whitespace-pre-line text-sm text-muted-foreground">
                  {t('selfAccept.confirmedNote', { note: (confirmed?.acceptedNote ?? doc.acceptedNote) as string })}
                </p>
              )}
            </section>
          )}

          {doc.status === 'accepted' && signBridgeUrl && (
            <section
              className="flex flex-col gap-3 rounded-md border border-primary/30 bg-primary/5 p-4 sm:flex-row sm:items-center sm:justify-between print:hidden"
              aria-labelledby="quote-to-sign-bridge-title"
              data-testid="quote-to-sign-bridge"
            >
              <div className="min-w-0 space-y-0.5">
                <h3 id="quote-to-sign-bridge-title" className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('signBridge.title')}
                </h3>
                <p className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                  {t('signBridge.hint')}
                </p>
              </div>
              <a
                href={signBridgeUrl}
                referrerPolicy="no-referrer"
                className={`${buttonVariants({ size: 'sm' })} min-h-11 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
                data-testid="quote-to-sign-bridge-btn"
              >
                {t('signBridge.button')}
              </a>
            </section>
          )}

          {hasCustomerResponse && (
            <section
              className="space-y-1 rounded-md border border-border bg-muted/40 p-4 print:break-inside-avoid"
              role="status"
              aria-label={
                activeResponseAction === 'decline' ? t('response.confirmedDeclineTitle') : t('response.confirmedRevisionTitle')
              }
              data-testid="quote-customer-response-banner"
            >
              <h3 className="text-sm font-semibold text-foreground">
                {activeResponseAction === 'decline' ? t('response.confirmedDeclineTitle') : t('response.confirmedRevisionTitle')}
              </h3>
              {activeResponseReason && (
                <p className="text-sm text-muted-foreground">
                  {t('response.confirmedReason', { reason: t(`response.reasons.${activeResponseReason}`) })}
                </p>
              )}
              {activeResponseAt && (
                <p className="text-sm text-muted-foreground">
                  {t('response.confirmedAt', { date: f.date(vietnamToday(new Date(activeResponseAt))) })}
                </p>
              )}
              {activeResponseNote && (
                <p className="break-words whitespace-pre-line text-sm text-muted-foreground">
                  {t('response.confirmedNote', { note: activeResponseNote })}
                </p>
              )}
            </section>
          )}

          {canSelfAccept && (
            <section
              className="space-y-3 rounded-md border border-border p-4 print:hidden"
              aria-labelledby="quote-self-accept-title"
              data-testid="quote-self-accept"
            >
              <h3 id="quote-self-accept-title" className="text-sm font-semibold text-foreground">
                {t('selfAccept.title')}
              </h3>
              <p className="text-sm text-muted-foreground">{t('selfAccept.hint')}</p>
              <form onSubmit={handleSelfAcceptSubmit} noValidate className="space-y-3">
                <Field label={t('selfAccept.nameLabel')}>
                  {(c) => (
                    <Input
                      {...c}
                      required
                      maxLength={QUOTE_ACCEPTED_BY_NAME_MAX}
                      placeholder={t('selfAccept.namePlaceholder')}
                      value={acceptedByName}
                      onChange={(e) => {
                        setAcceptedByName(e.target.value);
                        if (nameMissing) setNameMissing(false);
                      }}
                      data-testid="quote-self-accept-name"
                    />
                  )}
                </Field>
                <Field label={t('selfAccept.noteLabel')}>
                  {(c) => (
                    <Textarea
                      {...c}
                      rows={2}
                      maxLength={QUOTE_ACCEPTED_NOTE_MAX}
                      placeholder={t('selfAccept.notePlaceholder')}
                      value={acceptedNote}
                      onChange={(e) => setAcceptedNote(e.target.value)}
                      data-testid="quote-self-accept-note"
                    />
                  )}
                </Field>
                <p className="text-sm font-medium tabular-nums text-foreground" data-testid="quote-self-accept-total">
                  {t('selfAccept.summaryTotal', { total: money(amountDueDec.toFixed()) })}
                </p>
                {displayTotals.promoMinOrderNotMet && doc.promoTerms?.minOrderAmount && (
                  <ErrorText>
                    {t('promoMinOrderWarning', {
                      amount: money(doc.promoTerms.minOrderAmount),
                      code: doc.promoCode ?? '',
                    })}
                  </ErrorText>
                )}
                {!hasPositiveSelection && <ErrorText>{t('selfAccept.emptySelection')}</ErrorText>}
                {nameMissing && <ErrorText>{t('selfAccept.nameRequired')}</ErrorText>}
                {acceptMutation.error && <ErrorText>{errorMessage(acceptMutation.error)}</ErrorText>}
                <Button
                  type="submit"
                  className="max-md:min-h-11"
                  loading={acceptMutation.isPending}
                  disabled={acceptMutation.isPending || !hasPositiveSelection || displayTotals.promoMinOrderNotMet}
                  data-testid="quote-self-accept-submit"
                >
                  {acceptMutation.isPending ? t('selfAccept.submitting') : t('selfAccept.submit')}
                </Button>
              </form>
            </section>
          )}

          {canRespond && (
            <section
              className="space-y-3 rounded-md border border-border p-4 print:hidden"
              aria-labelledby="quote-customer-response-title"
              data-testid="quote-customer-response"
            >
              <div className="space-y-1">
                <h3 id="quote-customer-response-title" className="text-sm font-semibold text-foreground">
                  {t('response.title')}
                </h3>
                <p className="text-sm text-muted-foreground">{t('response.hint')}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant={responseOpen && responseAction === 'request_revision' ? 'secondary' : 'outline'}
                  className="min-h-11 sm:min-h-9"
                  aria-expanded={responseOpen && responseAction === 'request_revision'}
                  onClick={() => {
                    setResponseAction('request_revision');
                    setResponseOpen(true);
                  }}
                  data-testid="quote-response-open-revision"
                >
                  {t('response.actionRequestRevision')}
                </Button>
                <Button
                  type="button"
                  variant={responseOpen && responseAction === 'decline' ? 'destructive' : 'outline'}
                  className="min-h-11 sm:min-h-9"
                  aria-expanded={responseOpen && responseAction === 'decline'}
                  onClick={() => {
                    setResponseAction('decline');
                    setResponseOpen(true);
                  }}
                  data-testid="quote-response-open-decline"
                >
                  {t('response.actionDecline')}
                </Button>
              </div>
              {responseOpen && (
                <form onSubmit={handleResponseSubmit} noValidate className="space-y-3 border-t border-border pt-3" data-testid="quote-response-form">
                  <fieldset className="space-y-2">
                    <legend className="text-xs font-medium text-foreground">{t('response.reasonLegend')}</legend>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {QUOTE_DECLINE_REASON_CODES.map((code) => (
                        <label
                          key={code}
                          className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-muted/40"
                        >
                          <input
                            type="radio"
                            name="quote-response-reason"
                            value={code}
                            checked={responseReason === code}
                            onChange={() => setResponseReason(code)}
                            data-testid={`quote-response-reason-${code}`}
                          />
                          <span>{t(`response.reasons.${code}`)}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                  <Field label={t('response.noteLabel')}>
                    {(c) => (
                      <Textarea
                        {...c}
                        rows={2}
                        maxLength={QUOTE_CUSTOMER_RESPONSE_NOTE_MAX}
                        placeholder={t('response.notePlaceholder')}
                        value={responseNote}
                        onChange={(e) => setResponseNote(e.target.value)}
                        data-testid="quote-response-note"
                      />
                    )}
                  </Field>
                  {declineMutation.error && <ErrorText>{errorMessage(declineMutation.error)}</ErrorText>}
                  <Button
                    type="submit"
                    variant={responseAction === 'decline' ? 'destructive' : 'default'}
                    className="min-h-11 sm:min-h-9"
                    loading={declineMutation.isPending}
                    disabled={declineMutation.isPending}
                    data-testid="quote-response-submit"
                  >
                    {declineMutation.isPending
                      ? t('response.submitting')
                      : responseAction === 'decline'
                        ? t('response.submitDecline')
                        : t('response.submitRevision')}
                  </Button>
                </form>
              )}
            </section>
          )}

          {/* How the customer answers (#3644): there is no accept button here, the seller records the yes, so the seller's phone, Zalo and email are the way to reply. */}
          {doc.status === 'sent' && (dialOf(doc.seller.phone ?? '') || mailOf(doc.seller.email ?? '')) && (
            <section className="space-y-2 rounded-md border border-border p-4 print:hidden" aria-labelledby="quote-answer-title" data-testid="quote-answer">
              <h3 id="quote-answer-title" className="text-sm font-medium text-foreground">
                {t('answer.title')}
              </h3>
              <p className="text-muted-foreground">{t(doc.expired ? 'answer.expiredHint' : 'answer.hint', { seller: doc.seller.name })}</p>
              <div className="flex flex-wrap gap-2">
                {dialOf(doc.seller.phone ?? '') && (
                  <a href={`tel:${dialOf(doc.seller.phone ?? '')}`} className={buttonVariants({ size: 'sm', variant: 'outline' })}>
                    {t('answer.call', { phone: doc.seller.phone ?? '' })}
                  </a>
                )}
                {!isGlobalPack && zaloOf(doc.seller.phone ?? '') && (
                  <a href={`https://zalo.me/${zaloOf(doc.seller.phone ?? '')}`} target="_blank" rel="noopener noreferrer" className={buttonVariants({ size: 'sm', variant: 'outline' })}>
                    {t('answer.zalo')}
                  </a>
                )}
                {mailOf(doc.seller.email ?? '') && (
                  <a
                    href={`mailto:${mailOf(doc.seller.email ?? '')}?subject=${encodeURIComponent(t('title', { number: doc.number }))}`}
                    className={buttonVariants({ size: 'sm', variant: 'outline' })}
                  >
                    {t('answer.email')}
                  </a>
                )}
              </div>
            </section>
          )}

          {doc.notes && (
            <section className="space-y-1 print:break-inside-avoid">
              <h3 className="text-xs font-medium uppercase text-muted-foreground">{t('notes')}</h3>
              <p className="break-words whitespace-pre-line">{doc.notes}</p>
            </section>
          )}
          {doc.terms && (
            <section className="space-y-1 print:break-inside-avoid">
              <h3 className="text-xs font-medium uppercase text-muted-foreground">{t('terms')}</h3>
              <p className="break-words whitespace-pre-line">{doc.terms}</p>
            </section>
          )}
          {showPaymentCollection && pc && (
            <section
              className="space-y-3 rounded-md border border-border p-4 print:break-inside-avoid"
              aria-labelledby="quote-payment-collection-title"
              data-testid="quote-payment-collection"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="quote-payment-collection-title" className="text-sm font-medium text-foreground">
                  {t('paymentCollection.title')}
                </h3>
                <Badge
                  variant={pc.status === 'paid' ? 'default' : 'secondary'}
                  data-testid="quote-payment-collection-status"
                >
                  {pc.status === 'paid' ? t('paymentCollection.paidBadge') : t('paymentCollection.pendingBadge')}
                </Badge>
              </div>
              {pc.status === 'paid' && pc.paidAt && (
                <p className="text-xs text-muted-foreground" data-testid="quote-payment-collection-paid-at">
                  {t('paymentCollection.paidOn', { date: f.date(vietnamToday(new Date(pc.paidAt))) })}
                </p>
              )}
              {pcQrSvg && pcQrSvg.ok && (
                <div className="flex flex-col items-center gap-1.5 pt-1">
                  <div className="w-fit rounded-xl border border-border bg-image-surface p-3 text-foreground dark:text-background">
                    <svg
                      viewBox={pcQrSvg.viewBox}
                      className="h-48 w-48"
                      role="img"
                      aria-label={t('paymentCollection.qrAlt', { number: doc.number })}
                      shapeRendering="crispEdges"
                      data-testid="quote-payment-collection-qr"
                    >
                      <path d={pcQrSvg.d} fill="currentColor" />
                    </svg>
                  </div>
                  <p className="text-center text-xs text-muted-foreground">{t('paymentCollection.scanHint')}</p>
                </div>
              )}
              <dl className="space-y-1.5 rounded-md bg-muted/30 p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted-foreground">{t('paymentCollection.amountLabel')}</dt>
                  <dd className="font-semibold tabular-nums text-foreground">{f.money(pc.amount, pc.currency ?? quoteCurrency)}</dd>
                </div>
                {pc.bankCode && (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('paymentCollection.bankCodeLabel')}</dt>
                    <dd className="font-medium text-foreground">{pc.bankCode}</dd>
                  </div>
                )}
                {pc.virtualAccountNumber && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('paymentCollection.vaLabel')}</dt>
                    <dd className="flex items-center gap-2">
                      <span className="font-mono font-semibold text-foreground" data-testid="quote-payment-collection-va">
                        {pc.virtualAccountNumber}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 sm:min-h-8 text-xs motion-reduce:transition-none print:hidden"
                        aria-label={t('paymentCollection.copyVaAria')}
                        onClick={() => void handleCopyVa(pc.virtualAccountNumber as string)}
                      >
                        {t('paymentCollection.copyVaButton')}
                      </Button>
                    </dd>
                  </div>
                )}
                {vietQr?.transferCode && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('vietQr.transferCodeLabel')}</dt>
                    <dd className="flex items-center gap-2">
                      <span className="font-mono font-semibold text-foreground" data-testid="quote-payment-collection-transfer-code">
                        {vietQr.transferCode}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 sm:min-h-8 text-xs motion-reduce:transition-none print:hidden"
                        aria-label={t('vietQr.copyCodeAria')}
                        onClick={() => void handleCopyVietQrField(vietQr.transferCode, 'code')}
                      >
                        {t('vietQr.copyCodeButton')}
                      </Button>
                    </dd>
                  </div>
                )}
              </dl>
              {pcPayUrl && (
                <div className="print:hidden">
                  <a
                    href={pcPayUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`${buttonVariants({ size: 'sm' })} min-h-11 sm:min-h-9 motion-reduce:transition-none`}
                    data-testid="quote-payment-collection-link"
                  >
                    {t('paymentCollection.payOnlineButton')}
                  </a>
                </div>
              )}
              <div role="status" aria-live="polite" className="sr-only" data-testid="quote-payment-collection-copy-status">
                {copyStatus}
              </div>
            </section>
          )}
          {showVietQr && vietQr && (
            <section
              className="space-y-3 rounded-md border border-border p-4 print:break-inside-avoid"
              aria-labelledby="quote-vietqr-title"
              data-testid="quote-vietqr"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="quote-vietqr-title" className="text-sm font-medium text-foreground">
                  {t('vietQr.title')}
                </h3>
                <Badge variant={vietQr.status === 'paid' ? 'default' : 'secondary'} data-testid="quote-vietqr-status">
                  {vietQr.status === 'paid' ? t('vietQr.paidBadge') : t('vietQr.pendingBadge')}
                </Badge>
              </div>
              {vietQr.status === 'paid' && vietQr.paidAt && (
                <p className="text-xs text-muted-foreground" data-testid="quote-vietqr-paid-at">
                  {t('vietQr.paidOn', { date: f.date(vietnamToday(new Date(vietQr.paidAt))) })}
                </p>
              )}
              {vietQr.status === 'pending' && vietQrSvg && vietQrSvg.ok && (
                <div className="flex flex-col items-center gap-1.5 pt-1">
                  <div className="w-fit rounded-xl border border-border bg-image-surface p-3 text-foreground dark:text-background">
                    <svg
                      viewBox={vietQrSvg.viewBox}
                      className="h-48 w-48"
                      role="img"
                      aria-label={t('vietQr.qrAlt', { number: doc.number })}
                      shapeRendering="crispEdges"
                      data-testid="quote-vietqr-svg"
                    >
                      <path d={vietQrSvg.d} fill="currentColor" />
                    </svg>
                  </div>
                  <p className="text-center text-xs text-muted-foreground">{t('vietQr.scanHint')}</p>
                </div>
              )}
              <dl className="space-y-1.5 rounded-md bg-muted/30 p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted-foreground">{t('vietQr.amountLabel')}</dt>
                  <dd className="font-semibold tabular-nums text-foreground" data-testid="quote-vietqr-amount">
                    {f.money(vietQr.amount, 'VND')}
                  </dd>
                </div>
                {vietQr.bankCode && (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('vietQr.bankCodeLabel')}</dt>
                    <dd className="font-medium text-foreground" data-testid="quote-vietqr-bank">
                      {vietQr.bankCode}
                    </dd>
                  </div>
                )}
                {vietQr.accountNumber && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('vietQr.accountLabel')}</dt>
                    <dd className="flex items-center gap-2">
                      <span className="font-mono font-semibold text-foreground" data-testid="quote-vietqr-account">
                        {vietQr.accountNumber}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 sm:min-h-8 text-xs motion-reduce:transition-none print:hidden"
                        aria-label={t('vietQr.copyAccountAria')}
                        onClick={() => void handleCopyVietQrField(vietQr.accountNumber as string, 'account')}
                      >
                        {t('vietQr.copyAccountButton')}
                      </Button>
                    </dd>
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <dt className="text-muted-foreground">{t('vietQr.transferCodeLabel')}</dt>
                  <dd className="flex items-center gap-2">
                    <span className="font-mono font-semibold text-foreground" data-testid="quote-vietqr-code">
                      {vietQr.transferCode}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 sm:min-h-8 text-xs motion-reduce:transition-none print:hidden"
                      aria-label={t('vietQr.copyCodeAria')}
                      onClick={() => void handleCopyVietQrField(vietQr.transferCode, 'code')}
                    >
                      {t('vietQr.copyCodeButton')}
                    </Button>
                  </dd>
                </div>
              </dl>
              <div role="status" aria-live="polite" className="sr-only" data-testid="quote-vietqr-copy-status">
                {copyStatus}
              </div>
            </section>
          )}
          {doc.milestones && doc.milestones.length > 0 && (
            <section
              className="space-y-3 rounded-md border border-border p-4 print:break-inside-avoid"
              aria-labelledby="quote-milestones-title"
              data-testid="quote-milestones"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="quote-milestones-title" className="text-sm font-medium text-foreground">
                  {t('milestones.title')}
                </h3>
                {doc.milestoneSummary && (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('milestones.progress', {
                      paid: f.money(doc.milestoneSummary.paidAmount, quoteCurrency),
                      total: f.money(doc.total, quoteCurrency),
                      paidCount: String(doc.milestoneSummary.paidCount),
                      count: String(doc.milestoneSummary.count),
                    })}
                  </span>
                )}
              </div>
              <ol className="space-y-2">
                {doc.milestones.map((m) => {
                  const mQrSvg =
                    m.vietQr && m.vietQr.status === 'pending' && m.vietQr.qrData ? safeQrSvgPath(m.vietQr.qrData, 2) : null;
                  const showMilestoneQr = Boolean(
                    m.vietQr &&
                      m.vietQr.status === 'pending' &&
                      mQrSvg &&
                      mQrSvg.ok &&
                      doc.status !== 'declined' &&
                      !hasCustomerResponse &&
                      decMoney(displayTotals.total).equals(decMoney(doc.total)),
                  );
                  return (
                    <li
                      key={m.position}
                      className="space-y-2 rounded-md border border-border/80 bg-muted/20 p-3 text-xs"
                      data-testid={`quote-milestone-item-${m.position}`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              #{m.position} · {m.label}
                            </span>
                            {m.percent && <span className="text-muted-foreground">({m.percent}%)</span>}
                            <Badge variant={m.status === 'paid' ? 'default' : 'secondary'}>
                              {t(`milestones.status.${m.status}`)}
                            </Badge>
                          </div>
                          <p className="text-muted-foreground">
                            {m.dueDate
                              ? t('milestones.dueFixedDate', { date: f.date(m.dueDate) })
                              : m.dueKind === 'days_after_order' && m.dueDays !== null
                                ? t('milestones.dueDaysAfterOrder', { days: String(m.dueDays) })
                                : t('milestones.dueOnAcceptance')}
                          </p>
                        </div>
                        <span className="font-semibold tabular-nums text-foreground">
                          {f.money(m.amount, quoteCurrency)}
                        </span>
                      </div>
                      {showMilestoneQr && m.vietQr && mQrSvg && mQrSvg.ok && (
                        <div className="space-y-2 border-t border-border/70 pt-2.5" data-testid={`quote-milestone-vietqr-${m.position}`}>
                          <p className="font-medium text-foreground">
                            {t('milestones.nextQrTitle', { n: String(m.position), label: m.label })}
                          </p>
                          <div className="flex flex-col items-center gap-1.5">
                            <div className="w-fit rounded-xl border border-border bg-image-surface p-2.5 text-foreground dark:text-background">
                              <svg
                                viewBox={mQrSvg.viewBox}
                                className="h-44 w-44"
                                role="img"
                                aria-label={t('vietQr.qrAlt', { number: doc.number })}
                                shapeRendering="crispEdges"
                              >
                                <path d={mQrSvg.d} fill="currentColor" />
                              </svg>
                            </div>
                            <p className="text-center text-xs text-muted-foreground">{t('vietQr.scanHint')}</p>
                          </div>
                          <dl className="space-y-1.5 rounded-md bg-background p-2.5">
                            {m.vietQr.bankCode && (
                              <div className="flex items-center justify-between gap-2">
                                <dt className="text-muted-foreground">{t('vietQr.bankCodeLabel')}</dt>
                                <dd className="font-medium text-foreground">{m.vietQr.bankCode}</dd>
                              </div>
                            )}
                            {m.vietQr.accountNumber && (
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <dt className="text-muted-foreground">{t('vietQr.accountLabel')}</dt>
                                <dd className="flex items-center gap-2">
                                  <span className="font-mono font-semibold text-foreground">{m.vietQr.accountNumber}</span>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="min-h-11 sm:min-h-8 text-xs print:hidden"
                                    aria-label={t('vietQr.copyAccountAria')}
                                    onClick={() => void handleCopyVietQrField(m.vietQr!.accountNumber as string, 'account')}
                                  >
                                    {t('vietQr.copyAccountButton')}
                                  </Button>
                                </dd>
                              </div>
                            )}
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <dt className="text-muted-foreground">{t('vietQr.transferCodeLabel')}</dt>
                              <dd className="flex items-center gap-2">
                                <span className="font-mono font-semibold text-foreground" data-testid={`quote-milestone-code-${m.position}`}>
                                  {m.vietQr.transferCode}
                                </span>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="min-h-11 sm:min-h-8 text-xs print:hidden"
                                  aria-label={t('vietQr.copyCodeAria')}
                                  onClick={() => void handleCopyVietQrField(m.vietQr!.transferCode, 'code')}
                                >
                                  {t('vietQr.copyCodeButton')}
                                </Button>
                              </dd>
                            </div>
                          </dl>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
              <div role="status" aria-live="polite" className="sr-only">
                {copyStatus}
              </div>
            </section>
          )}
          {doc.seller.bankNote && (
            <section className="space-y-1 print:break-inside-avoid">
              <h3 className="text-xs font-medium uppercase text-muted-foreground">{t('bank')}</h3>
              <p className="break-words whitespace-pre-line">{doc.seller.bankNote}</p>
            </section>
          )}
        </article>
      )}
      <footer className="flex justify-center pt-2 text-xs text-subtle-foreground print:hidden">
        <Logo />
      </footer>
    </main>
  );
}
