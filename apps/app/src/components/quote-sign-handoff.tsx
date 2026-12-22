// SPDX-License-Identifier: AGPL-3.0-only
// Browser-carried handoff from an Engage quote to Ludy eSign (#3512, ADR-0050, docs/plan/esign.md Slice 2b).
// Strictly gated on both deployment installation and per-org enablement/entitlement (ADR-0053): when 'sign' is off,
// zero sign.* queries run and no eSign UI controls render. Engage never writes ludy_sign tables directly.
import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { z } from 'zod';
import {
  vietnamDate,
  vietnamToday,
  type ProjectByCrmSourceItem,
  type Quote,
  type QuoteDecided,
  type QuoteStatus,
  type QuoteSummary,
  type SalesOrderHandoff,
  type SalesOrderSummary,
  type SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { quoteLabel } from './quote-send.tsx';
import { ErrorText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { keyFor, type KeyHolder } from '../lib/ads.ts';
import { apiFetch, client, clientForOrg, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { ApiError } from '../lib/errors.ts';
import { formatDate } from '../lib/format.ts';
import { allDiscounted, invoiceInput, invoicePlan, nothingLeft } from '../lib/order-handoff.ts';
import { installedModules } from '../lib/org-modules.ts';
import { uploadSignPdf, type SignInstallmentPreset } from '../lib/sign-api.ts';
import type { SignEnvelopeStatus } from '../lib/sign-fields.ts';
import { buildInstallmentHandoffSearch, isSignInstallmentPreset } from '../lib/sign-installment-invoice.ts';

const HANDOFF_ELIGIBLE_QUOTE_STATUSES = new Set<QuoteStatus>(['draft', 'sent', 'accepted']);
const RETRYABLE_ENVELOPE_STATUSES = new Set<SignEnvelopeStatus>(['voided', 'expired', 'declined']);
const zValidEmail = z.email().max(254);

export const SIGN_STATUS_BADGE_VARIANT: Record<
  SignEnvelopeStatus,
  'secondary' | 'warning' | 'success' | 'destructive' | 'outline'
> = {
  draft: 'secondary',
  sent: 'warning',
  in_progress: 'warning',
  completed: 'success',
  declined: 'destructive',
  voided: 'outline',
  expired: 'warning',
};

export interface QuoteSignSource {
  id: string;
  number: string | null;
  revision: number;
  status: QuoteStatus;
  expired: boolean;
  dealTitle: string;
  partyName: string;
  currency?: string | null | undefined;
  total?: string | null | undefined;
  sentAt?: string | null | undefined;
  updatedAt?: string | undefined;
  version?: number | undefined;
  sentPdfSha256?: string | null | undefined;
  hasSellerLogo?: boolean | undefined;
  buyerName?: string | null | undefined;
  buyerEmail?: string | null | undefined;
}

export interface QuoteSignHandoffProps {
  quote: QuoteSignSource;
  canEdit: boolean;
  envelope?: SignEnvelopeBySourceItem | null | undefined;
  envelopeLoading?: boolean | undefined;
  unfinishedEnvelopeId?: string | null | undefined;
  signEnabled?: boolean | undefined;
  onCreated?: ((envelopeId: string) => void) | undefined;
}

const quoteSignPdfMismatchKey = (quoteId: string) => ['crm', 'quote-sign-pdf-mismatch', quoteId] as const;

function useQuoteEnvelopePdfMismatch(quoteId: string, envelopeId: string | null | undefined): boolean {
  const mismatchQuery = useQuery<string | null>({
    queryKey: quoteSignPdfMismatchKey(quoteId),
    queryFn: async () => null,
    enabled: false,
  });
  return Boolean(envelopeId && mismatchQuery.data === envelopeId);
}

export function signModuleDeployed(): boolean {
  try {
    return getConfig().modules.includes('sign');
  } catch {
    return false;
  }
}

export function useSignAppEnabled(active = true): boolean {
  const deployed = active && signModuleDeployed();
  const orgApps = useQuery({
    ...orpc.org.apps.queryOptions(),
    enabled: deployed,
    retry: false,
  });
  if (!deployed) return false;
  return orgApps.data?.apps.find((app) => app.id === 'sign')?.effective === true;
}

const ACTIVE_ENVELOPE_POLL_MS = 15_000;
const SEALING_ENVELOPE_POLL_MS = 5_000;

export function signEnvelopePollMs(items: readonly SignEnvelopeBySourceItem[] | undefined): number | false {
  if (!items || items.length === 0) return false;
  if (items.some((e) => e.status === 'completed' && (e.sealStatus === null || e.sealStatus === 'pending'))) {
    return SEALING_ENVELOPE_POLL_MS;
  }
  if (items.some((e) => e.status === 'draft' || e.status === 'sent' || e.status === 'in_progress')) {
    return ACTIVE_ENVELOPE_POLL_MS;
  }
  return false;
}

// Draft quotes remain editable via crm.quotes.save under the same quote ID, and crm.quotes.send
// later transitions that same quote ID to 'sent' (setting sentAt and freezing its content).
// An envelope is stale whenever a draft changed after envelope creation OR a non-draft quote
// was sent after that envelope was created from an earlier draft.
export function isDraftSignEnvelopeStale(
  quote: Pick<QuoteSignSource, 'status' | 'updatedAt' | 'sentAt' | 'sentPdfSha256' | 'hasSellerLogo'>,
  envelope: Pick<SignEnvelopeBySourceItem, 'status' | 'createdAt' | 'sourceSha256'> | null | undefined,
): boolean {
  if (!envelope || RETRYABLE_ENVELOPE_STATUSES.has(envelope.status)) return false;
  // sentPdfSha256 attests the 'sent' PDF; 'accepted' PDFs carry the acceptance stamp and cannot re-run quote accept.
  if (
    quote.status === 'sent' &&
    envelope.sourceSha256 &&
    quote.sentPdfSha256 &&
    quote.hasSellerLogo === false &&
    envelope.sourceSha256.toLowerCase() !== quote.sentPdfSha256.toLowerCase()
  ) {
    return true;
  }
  const envelopeCreatedMs = Date.parse(envelope.createdAt);
  if (!Number.isFinite(envelopeCreatedMs)) return false;
  if (quote.status === 'draft') {
    if (!quote.updatedAt) return false;
    const quoteUpdatedMs = Date.parse(quote.updatedAt);
    return Number.isFinite(quoteUpdatedMs) && quoteUpdatedMs > envelopeCreatedMs;
  }
  if (quote.sentAt) {
    const quoteSentMs = Date.parse(quote.sentAt);
    return Number.isFinite(quoteSentMs) && quoteSentMs > envelopeCreatedMs;
  }
  return false;
}

export function canStartQuoteSignHandoff(
  quote: Pick<QuoteSignSource, 'status' | 'expired' | 'updatedAt' | 'sentAt' | 'sentPdfSha256' | 'hasSellerLogo'>,
  envelope: Pick<SignEnvelopeBySourceItem, 'envelopeId' | 'status' | 'createdAt' | 'sourceSha256'> | null | undefined,
  unfinishedEnvelopeId: string | null = null,
  pdfMismatch = false,
): boolean {
  if (!HANDOFF_ELIGIBLE_QUOTE_STATUSES.has(quote.status) || quote.expired === true) {
    return false;
  }
  if (!envelope) return true;
  if (pdfMismatch || isDraftSignEnvelopeStale(quote, envelope)) return true;
  if (unfinishedEnvelopeId !== null && envelope.envelopeId === unfinishedEnvelopeId && envelope.status === 'draft') {
    return true;
  }
  return RETRYABLE_ENVELOPE_STATUSES.has(envelope.status);
}

async function resolveQuoteBuyer(
  quote: QuoteSignSource,
  rpc: Pick<typeof client, 'crm'> = client,
): Promise<{ name: string; email: string | null }> {
  let buyerName = quote.buyerName ?? null;
  let buyerEmail = quote.buyerEmail ?? null;

  if (buyerName === null && buyerEmail === null) {
    const quoteQueryKey = orpc.crm?.quotes?.get?.queryOptions?.({ input: { quoteId: quote.id } })?.queryKey;
    const cached = quoteQueryKey ? queryClient.getQueryData<Quote>(quoteQueryKey) : undefined;
    if (cached?.buyer) {
      buyerName = cached.buyer.name;
      buyerEmail = cached.buyer.email;
    } else if (quote.status !== 'draft') {
      const getQuote = rpc.crm?.quotes?.get;
      if (typeof getQuote === 'function') {
        const detail = await getQuote({ quoteId: quote.id }).catch(() => null);
        if (detail?.buyer) {
          buyerName = detail.buyer.name;
          buyerEmail = detail.buyer.email;
        }
      }
    }
  }

  const name = (buyerName ?? quote.partyName ?? '').trim().slice(0, 200);
  const rawEmail = buyerEmail?.trim() ?? '';
  const email = rawEmail && zValidEmail.safeParse(rawEmail).success ? rawEmail : null;
  return { name, email };
}

export interface QuoteSignHandoffAttempt {
  orgSlug?: string | null;
  envelopeTitle?: string;
  sourceFileId?: string;
  envelopeCreateKey: string;
  pendingCreate?: boolean;
  priorEnvelopeId?: string | null;
  envelopeId?: string;
  signerAddKey: string;
  signerAdded?: boolean;
}

export function createQuoteSignHandoffAttempt(priorEnvelopeId: string | null = null): QuoteSignHandoffAttempt {
  return {
    envelopeCreateKey: crypto.randomUUID(),
    signerAddKey: crypto.randomUUID(),
    priorEnvelopeId,
  };
}

export function resolveUnfinishedEnvelopeId(
  unfinished: { key: string; envelopeId: string | null; pendingCreate: boolean; priorEnvelopeId: string | null } | null,
  attemptKey: string,
  envelope: Pick<SignEnvelopeBySourceItem, 'envelopeId' | 'status' | 'signerCount'> | null | undefined,
): string | null {
  if (!unfinished || unfinished.key !== attemptKey) return null;
  if (unfinished.envelopeId) return unfinished.envelopeId;
  if (
    unfinished.pendingCreate &&
    envelope &&
    envelope.envelopeId !== unfinished.priorEnvelopeId &&
    envelope.status === 'draft' &&
    envelope.signerCount === 0
  ) {
    return envelope.envelopeId;
  }
  return null;
}

export interface QuoteSignHandoffDeps {
  quote: QuoteSignSource;
  slug: string;
  envelopeTitle: string;
  signerRoleLabel: string;
  navigate: (opts: {
    to: '/$slug/sign/envelopes/$id';
    params: { slug: string; id: string };
    search?: Record<string, string>;
  }) => unknown;
  attempt?: QuoteSignHandoffAttempt;
  installmentPreset?: SignInstallmentPreset | null | undefined;
  onCreated?: (envelopeId: string) => void;
}

function currentActiveOrg(): string | null {
  return typeof getCurrentOrg === 'function' ? getCurrentOrg() : null;
}

function isSameOrgActive(pinnedOrg: string | null): boolean {
  if (!pinnedOrg) return true;
  const live = currentActiveOrg();
  return live === null || live === pinnedOrg;
}

function assertSameOrgActive(pinnedOrg: string | null): void {
  if (!isSameOrgActive(pinnedOrg)) {
    throw new Error('Organization changed while preparing eSign envelope');
  }
}

export async function performQuoteSignHandoff({
  quote,
  slug,
  envelopeTitle,
  signerRoleLabel,
  navigate,
  attempt: givenAttempt,
  installmentPreset,
  onCreated,
}: QuoteSignHandoffDeps): Promise<string> {
  const pinnedOrg = slug || currentActiveOrg() || null;
  assertSameOrgActive(pinnedOrg);
  const attempt = givenAttempt ?? createQuoteSignHandoffAttempt();
  if (attempt.orgSlug && pinnedOrg && attempt.orgSlug !== pinnedOrg) {
    throw new Error('Organization changed while preparing eSign envelope');
  }
  attempt.orgSlug ??= pinnedOrg;
  const orgClient = pinnedOrg && typeof clientForOrg === 'function' ? clientForOrg(pinnedOrg) : client;
  attempt.envelopeTitle ??= envelopeTitle.trim().slice(0, 300);

  if (!attempt.sourceFileId) {
    const response = await apiFetch(
      `/api/crm/quotes/${encodeURIComponent(quote.id)}/pdf`,
      pinnedOrg ? { orgSlug: pinnedOrg } : undefined,
    );
    assertSameOrgActive(pinnedOrg);
    const blob = await response.blob();
    assertSameOrgActive(pinnedOrg);
    const baseLabel = quote.number ? quoteLabel(quote) : `bao-gia-${quote.id.slice(0, 8)}`;
    const filename = `${baseLabel.replace(/[^A-Za-z0-9_.-]+/g, '-')}.pdf`;
    const pdfFile = new File([blob], filename, { type: 'application/pdf' });
    const uploaded = await uploadSignPdf(pdfFile, pinnedOrg ?? undefined);
    assertSameOrgActive(pinnedOrg);
    attempt.sourceFileId = uploaded.fileId;
  }

  let attemptedCreateOrSigner = false;
  try {
    if (!attempt.envelopeId) {
      assertSameOrgActive(pinnedOrg);
      attemptedCreateOrSigner = true;
      attempt.pendingCreate = true;
      try {
        const created = await orgClient.sign.envelope.create({
          title: attempt.envelopeTitle,
          sourceKind: 'crm_quote',
          sourceId: quote.id,
          sourceFileId: attempt.sourceFileId,
          ...(quote.version !== undefined ? { expectedQuoteVersion: quote.version } : {}),
          idempotencyKey: attempt.envelopeCreateKey,
        });
        attempt.envelopeId = created.envelopeId;
        attempt.pendingCreate = false;
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'STALE_VERSION') {
          // Quote changed concurrently between PDF fetch and envelope creation: drop cached PDF upload so retry fetches fresh PDF/version (#9292).
          delete attempt.sourceFileId;
          attempt.pendingCreate = false;
          attempt.envelopeCreateKey = crypto.randomUUID();
          if (isSameOrgActive(pinnedOrg)) {
            await queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.key() });
          }
        }
        throw error;
      }
    }

    if (!attempt.signerAdded) {
      assertSameOrgActive(pinnedOrg);
      attemptedCreateOrSigner = true;
      const buyer = await resolveQuoteBuyer(quote, orgClient);
      assertSameOrgActive(pinnedOrg);
      if (buyer.name) {
        await orgClient.sign.signer.add({
          envelopeId: attempt.envelopeId,
          routingOrder: 1,
          signerRole: 'signer',
          roleLabel: signerRoleLabel,
          name: buyer.name,
          ...(buyer.email ? { email: buyer.email } : {}),
          deliveryMode: buyer.email ? 'email' : 'link',
          requireEmailOtp: false,
          idempotencyKey: attempt.signerAddKey,
        });
      }
      attempt.signerAdded = true;
    }
  } finally {
    if (attemptedCreateOrSigner && isSameOrgActive(pinnedOrg)) {
      await queryClient.invalidateQueries({ queryKey: orpc.sign.envelope.by_source.key() });
      await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      if (attempt.envelopeId) {
        onCreated?.(attempt.envelopeId);
      }
    }
  }

  assertSameOrgActive(pinnedOrg);
  const envelopeId = attempt.envelopeId;
  if (slug) {
    const isVndQuote = (quote.currency ?? 'VND').trim().toUpperCase() === 'VND';
    const search = isVndQuote
      ? buildInstallmentHandoffSearch({
          preset: installmentPreset,
          totalAmount: quote.total ?? null,
        })
      : undefined;
    await navigate({
      to: '/$slug/sign/envelopes/$id',
      params: { slug, id: envelopeId },
      ...(search ? { search } : {}),
    });
  }
  return envelopeId;
}

function QuoteSignHandoffView({
  quote,
  canEdit,
  envelope,
  envelopeLoading,
  unfinishedEnvelopeId: externalUnfinishedId,
  onCreated,
}: {
  quote: QuoteSignSource;
  canEdit: boolean;
  envelope: SignEnvelopeBySourceItem | null;
  envelopeLoading: boolean;
  unfinishedEnvelopeId?: string | null;
  onCreated?: (envelopeId: string) => void;
}) {
  const t = useTranslations('quotes.sign');
  const qc = useQueryClient();
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };
  const navigate = useNavigate();
  const pdfMismatch = useQuoteEnvelopePdfMismatch(quote.id, envelope?.envelopeId);
  const stale = isDraftSignEnvelopeStale(quote, envelope) || pdfMismatch;
  // Keyed on quote identity + version + edit timestamp (not envelopeId) so a mid-handoff failure after
  // envelope creation keeps the created envelopeId and retry button alive across by_source refetch.
  const attemptKey = `${quote.id}:${quote.version ?? ''}:${quote.updatedAt ?? ''}`;
  const attemptRef = useRef<{ key: string; attempt: QuoteSignHandoffAttempt } | null>(null);
  const [unfinished, setUnfinished] = useState<{
    key: string;
    envelopeId: string | null;
    pendingCreate: boolean;
    priorEnvelopeId: string | null;
  } | null>(null);
  const [installmentPreset, setInstallmentPreset] = useState<SignInstallmentPreset | ''>('');
  const isVndQuote = (quote.currency ?? 'VND').trim().toUpperCase() === 'VND';

  const handoff = useMutation({
    mutationFn: () => {
      const staleCachedAttempt =
        attemptRef.current?.key !== attemptKey ||
        (envelope !== null &&
          RETRYABLE_ENVELOPE_STATUSES.has(envelope.status) &&
          attemptRef.current.attempt.envelopeId === envelope.envelopeId);
      if (staleCachedAttempt || !attemptRef.current) {
        attemptRef.current = {
          key: attemptKey,
          attempt: createQuoteSignHandoffAttempt(envelope?.envelopeId ?? null),
        };
      }
      const label = quote.number ? quoteLabel(quote) : quote.dealTitle;
      return performQuoteSignHandoff({
        quote,
        slug,
        envelopeTitle: t('envelopeTitle', { label, party: quote.partyName }),
        signerRoleLabel: t('signerRoleLabel'),
        navigate: (opts) => navigate(opts),
        attempt: attemptRef.current.attempt,
        ...(isVndQuote && installmentPreset ? { installmentPreset } : {}),
        ...(onCreated ? { onCreated } : {}),
      });
    },
    onSuccess: () => {
      attemptRef.current = null;
      setUnfinished(null);
      void qc.removeQueries({ queryKey: quoteSignPdfMismatchKey(quote.id) });
    },
    onError: () => {
      const cur = attemptRef.current?.attempt;
      if (cur && !cur.signerAdded && (cur.envelopeId || cur.pendingCreate)) {
        setUnfinished({
          key: attemptKey,
          envelopeId: cur.envelopeId ?? null,
          pendingCreate: Boolean(cur.pendingCreate),
          priorEnvelopeId: cur.priorEnvelopeId ?? null,
        });
      }
    },
  });

  const unfinishedEnvelopeId =
    externalUnfinishedId ?? resolveUnfinishedEnvelopeId(unfinished, attemptKey, envelope);
  const showButton =
    canEdit && !envelopeLoading && canStartQuoteSignHandoff(quote, envelope, unfinishedEnvelopeId, pdfMismatch);
  const statusText = envelope ? t(stale ? 'status.stale' : `status.${envelope.status}`) : null;

  return (
    <>
      {envelope && statusText && (
        <Link
          to="/$slug/sign/envelopes/$id"
          params={{ slug, id: envelope.envelopeId }}
          aria-label={t('openLabel', { title: envelope.title, status: statusText })}
          className="inline-flex items-center rounded-4xl focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          data-testid="quote-sign-status"
          data-status={stale ? 'stale' : envelope.status}
        >
          <Badge variant={stale ? 'warning' : SIGN_STATUS_BADGE_VARIANT[envelope.status]}>{statusText}</Badge>
        </Link>
      )}
      {showButton && (
        <div className="inline-flex flex-wrap items-center gap-1.5" data-testid="quote-sign-handoff-actions">
          {isVndQuote && (
            <NativeSelect
              value={installmentPreset}
              onChange={(e) => {
                const val = e.target.value;
                setInstallmentPreset(isSignInstallmentPreset(val) ? val : '');
              }}
              disabled={handoff.isPending}
              aria-label={t('installmentPresetLabel')}
              className="h-8 max-md:min-h-11 w-auto text-xs"
              data-testid="quote-sign-installment-preset"
            >
              <NativeSelectOption value="">{t('installmentPresetNone')}</NativeSelectOption>
              <NativeSelectOption value="50_50">{t('installmentPreset5050')}</NativeSelectOption>
              <NativeSelectOption value="30_40_30">{t('installmentPreset304030')}</NativeSelectOption>
              <NativeSelectOption value="30_70">{t('installmentPreset3070')}</NativeSelectOption>
            </NativeSelect>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={handoff.isPending}
            onClick={() => {
              if (!handoff.isPending) handoff.mutate();
            }}
            data-testid="quote-send-esign"
          >
            {t('send')}
          </Button>
        </div>
      )}
      {handoff.error && (
        <div className="w-full" data-testid="quote-sign-error">
          <ErrorText>{errorMessage(handoff.error)}</ErrorText>
        </div>
      )}
    </>
  );
}

export const canDecideQuote = (quote: Pick<QuoteSummary, 'status' | 'expired'>, canEdit: boolean): boolean =>
  canEdit && quote.status === 'sent' && !quote.expired;

export function financeModuleInstalled(): boolean {
  try {
    return installedModules().includes('finance');
  } catch {
    return false;
  }
}

export function isCompletedSignQuoteBannerVisible(
  quote: Pick<QuoteSignSource, 'status' | 'updatedAt' | 'sentAt' | 'sentPdfSha256' | 'hasSellerLogo'>,
  envelope: Pick<SignEnvelopeBySourceItem, 'status' | 'createdAt' | 'sourceSha256'> | null | undefined,
  signEnabled: boolean,
): envelope is SignEnvelopeBySourceItem {
  return Boolean(
    signEnabled &&
      (quote.status === 'sent' || quote.status === 'accepted') &&
      envelope &&
      envelope.status === 'completed' &&
      !isDraftSignEnvelopeStale(quote, envelope),
  );
}

// Defaults acceptedOn to the envelope's completion date in Vietnam's calendar, safely clamped to [quote.sentAt, today].
export function defaultSignedAcceptDate(
  quote: Pick<QuoteSignSource, 'sentAt'>,
  envelope: Pick<SignEnvelopeBySourceItem, 'completedAt' | 'updatedAt'>,
  today: string = vietnamToday(),
): string {
  const rawInstant = envelope.completedAt ?? envelope.updatedAt;
  let candidate = today;
  if (rawInstant) {
    const parsed = new Date(rawInstant);
    if (!Number.isNaN(parsed.getTime())) {
      candidate = vietnamDate(parsed);
    }
  }
  if (candidate > today) candidate = today;
  if (quote.sentAt) {
    const sentParsed = new Date(quote.sentAt);
    if (!Number.isNaN(sentParsed.getTime())) {
      const sentDay = vietnamDate(sentParsed);
      if (candidate < sentDay) candidate = sentDay;
    }
  }
  return candidate;
}

// Shared invoice-draft handoff hook (#2818, #3477, Wave 1B-1 #9222): Kế toán creates a draft from confirmed order lines
// without discounts; the client keeps an idempotency key per payload across connection retries.
export function useOrderInvoiceDraft(
  orderId: string | undefined,
  enabled: boolean,
  held: ReadonlyMap<number, 'draft' | 'issued'> | undefined,
) {
  const read = useQuery({
    ...orpc.crm.salesOrders.handoff.queryOptions({ input: { orderId: orderId ?? '' } }),
    enabled: Boolean(orderId) && enabled,
  });
  const prevOrderId = useRef(orderId);
  const attempt = useRef<KeyHolder | null>(null);
  const sent = useRef<{ handoff: SalesOrderHandoff; lineNos?: number[] } | null>(null);
  if (prevOrderId.current !== orderId) {
    prevOrderId.current = orderId;
    attempt.current = null;
    sent.current = null;
  }
  const plan = invoicePlan(read.data?.lines ?? [], new Set(held?.keys()));
  const skipped = plan.skipped;
  const allSkipped = allDiscounted(plan);
  const hidden = nothingLeft(plan);
  const invoice = useMutation({
    mutationFn: async () => {
      if (!orderId) throw new Error('Order ID is required');
      if (sent.current !== null && attempt.current !== null) {
        const again = sent.current;
        const draft = await client.einvoice.drafts.fromOrder({ ...again, idempotencyKey: attempt.current.key });
        return { draft, skipped: invoicePlan(again.handoff.lines).skipped };
      }
      const handoff = await client.crm.salesOrders.handoff({ orderId });
      const fresh = await client.einvoice.drafts.orderLines({ orderIds: [orderId] }).catch(() => null);
      const heldNow = new Set((fresh?.orders.find((o) => o.orderId === orderId)?.lines ?? []).map((l) => l.lineNo));
      const input = invoiceInput(handoff, heldNow);
      if (input === null) throw new ApiError(heldNow.size > 0 ? 'ORDER_NOTHING_TO_INVOICE' : 'ORDER_LINE_DISCOUNTED', 409, null);
      attempt.current = keyFor(attempt.current, JSON.stringify(input));
      sent.current = input;
      const draft = await client.einvoice.drafts.fromOrder({ ...input, idempotencyKey: attempt.current.key });
      return { draft, skipped: invoicePlan(handoff.lines, heldNow).skipped };
    },
    onSuccess: () => {
      attempt.current = null;
      sent.current = null;
      void queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.key() });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        attempt.current = null;
        sent.current = null;
      }
      void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.key() });
    },
  });
  return { invoice, skipped, allSkipped, hidden, open: plan.open, partial: plan.claimed.length > 0 || plan.skipped.length > 0 };
}

function useQuoteEnvelopeQuery(quoteId: string, enabled: boolean) {
  return useQuery({
    ...orpc.sign.envelope.by_source.queryOptions({
      input: { sourceKind: 'crm_quote', sourceIds: [quoteId] },
    }),
    enabled,
    retry: false,
    refetchInterval: (query) => (enabled ? signEnvelopePollMs(query.state.data?.items) : false),
  });
}

function QuoteSignHandoffOwn({
  quote,
  canEdit,
  envelopeLoading,
  unfinishedEnvelopeId,
  onCreated,
}: {
  quote: QuoteSignSource;
  canEdit: boolean;
  envelopeLoading?: boolean;
  unfinishedEnvelopeId?: string | null;
  onCreated?: (envelopeId: string) => void;
}) {
  const ownQuery = useQuoteEnvelopeQuery(quote.id, true);
  const envelope = ownQuery.data?.items.find((item) => item.sourceId === quote.id) ?? null;
  return (
    <QuoteSignHandoffView
      quote={quote}
      canEdit={canEdit}
      envelope={envelope}
      envelopeLoading={envelopeLoading ?? (ownQuery.isPending || ownQuery.isError)}
      {...(unfinishedEnvelopeId !== undefined ? { unfinishedEnvelopeId } : {})}
      {...(onCreated ? { onCreated } : {})}
    />
  );
}

export function QuoteSignHandoff(props: QuoteSignHandoffProps) {
  const orgSignEnabled = useSignAppEnabled(props.signEnabled === undefined);
  const signEnabled = props.signEnabled ?? orgSignEnabled;
  if (!signEnabled) return null;
  if (props.envelope !== undefined) {
    return (
      <QuoteSignHandoffView
        quote={props.quote}
        canEdit={props.canEdit}
        envelope={props.envelope}
        envelopeLoading={props.envelopeLoading ?? false}
        {...(props.unfinishedEnvelopeId !== undefined ? { unfinishedEnvelopeId: props.unfinishedEnvelopeId } : {})}
        {...(props.onCreated ? { onCreated: props.onCreated } : {})}
      />
    );
  }
  return (
    <QuoteSignHandoffOwn
      quote={props.quote}
      canEdit={props.canEdit}
      {...(props.envelopeLoading !== undefined ? { envelopeLoading: props.envelopeLoading } : {})}
      {...(props.unfinishedEnvelopeId !== undefined ? { unfinishedEnvelopeId: props.unfinishedEnvelopeId } : {})}
      {...(props.onCreated ? { onCreated: props.onCreated } : {})}
    />
  );
}

export interface QuoteSignedBannerProps {
  quote: QuoteSignSource & Pick<QuoteSummary, 'version'>;
  canEdit: boolean;
  signEnabled?: boolean | undefined;
  envelope?: SignEnvelopeBySourceItem | null | undefined;
  confirmedOrder?: Pick<SalesOrderSummary, 'id' | 'number'> | null | undefined;
  heldLines?: ReadonlyMap<number, 'draft' | 'issued'> | null | undefined;
  onAccepted?: ((decided: QuoteDecided) => void) | undefined;
  projectsEnabled?: boolean | undefined;
  linkedProject?: Pick<ProjectByCrmSourceItem, 'id' | 'name'> | null | undefined;
  onCreateProject?: (() => void) | undefined;
}

function QuoteSignedBannerView({
  quote,
  canEdit,
  envelope,
  confirmedOrder,
  heldLines,
  onAccepted,
  projectsEnabled,
  linkedProject,
  onCreateProject,
}: {
  quote: QuoteSignSource & Pick<QuoteSummary, 'version'>;
  canEdit: boolean;
  envelope: SignEnvelopeBySourceItem;
  confirmedOrder?: Pick<SalesOrderSummary, 'id' | 'number'> | null | undefined;
  heldLines?: ReadonlyMap<number, 'draft' | 'issued'> | null | undefined;
  onAccepted?: ((decided: QuoteDecided) => void) | undefined;
  projectsEnabled?: boolean | undefined;
  linkedProject?: Pick<ProjectByCrmSourceItem, 'id' | 'name'> | null | undefined;
  onCreateProject?: (() => void) | undefined;
}) {
  const t = useTranslations('quotes.sign');
  const tProjectKickoff = useTranslations('quotes.projectKickoff');
  const qc = useQueryClient();
  const { locale } = useLocaleSetting();
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };
  const [justAccepted, setJustAccepted] = useState<{
    quoteId: string;
    orderId: string | null;
    orderNumber: string | null;
  } | null>(null);
  const pdfMismatch = useQuoteEnvelopePdfMismatch(quote.id, envelope.envelopeId);

  const defaultDate = defaultSignedAcceptDate(quote, envelope);
  const accept = useMutation({
    mutationFn: () =>
      client.crm.quotes.accept({
        quoteId: quote.id,
        version: quote.version,
        acceptedOn: defaultDate,
        acceptedVia: 'esign',
        acceptedEnvelopeId: envelope.envelopeId,
      }),
    onSuccess: (decided) => {
      void qc.removeQueries({ queryKey: quoteSignPdfMismatchKey(quote.id) });
      setJustAccepted({
        quoteId: decided.quoteId,
        orderId: decided.orderId,
        orderNumber: decided.orderNumber,
      });
      onAccepted?.(decided);
      void qc.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
      void qc.invalidateQueries({ queryKey: orpc.crm.quotes.key() });
    },
    onError: (error) => {
      if ((error as { code?: unknown } | null)?.code === 'ACCEPT_ENVELOPE_PDF_MISMATCH') {
        qc.setQueryData<string | null>(quoteSignPdfMismatchKey(quote.id), envelope.envelopeId);
      }
      void qc.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
      void qc.invalidateQueries({ queryKey: orpc.crm.quotes.key() });
    },
  });

  const justAcceptedForQuote = justAccepted?.quoteId === quote.id ? justAccepted : null;
  const fallbackOrder = justAcceptedForQuote?.orderId
    ? { id: justAcceptedForQuote.orderId, number: justAcceptedForQuote.orderNumber ?? '' }
    : null;
  const activeOrder = confirmedOrder === undefined ? fallbackOrder : confirmedOrder;
  const isAccepted = quote.status === 'accepted' || Boolean(justAcceptedForQuote);
  const showAccept = canDecideQuote(quote, canEdit) && !isAccepted && !pdfMismatch;
  const withFinance = financeModuleInstalled();
  const orderId = activeOrder?.id;
  const invoiceReadEnabled = Boolean(canEdit && withFinance && isAccepted && orderId);
  const needsOwnInvoiceStates = invoiceReadEnabled && heldLines === undefined;
  const invoiceStates = useQuery({
    ...orpc.einvoice.drafts.orderLines.queryOptions({ input: { orderIds: orderId ? [orderId] : [] } }),
    enabled: needsOwnInvoiceStates,
    retry: false,
  });
  const resolvedHeldMap =
    heldLines !== undefined
      ? (heldLines ?? undefined)
      : orderId && invoiceStates.data
        ? new Map(
            (invoiceStates.data.orders.find((x) => x.orderId === orderId)?.lines ?? []).map(
              (l) => [l.lineNo, l.state] as const,
            ),
          )
        : undefined;
  const draft = useOrderInvoiceDraft(orderId, invoiceReadEnabled, resolvedHeldMap);
  const completedDay = envelope.completedAt ? formatDate(vietnamDate(envelope.completedAt), locale) : null;

  return (
    <section
      className="w-full space-y-2 rounded-md border border-success/40 bg-success/10 p-3 text-sm"
      aria-label={t('signedBannerTitle')}
      data-testid="quote-signed-banner"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="success">{t('signedBannerTitle')}</Badge>
          {envelope.certificateCode && (
            <span className="text-xs font-medium text-foreground tabular-nums" data-testid="quote-signed-certificate">
              {t('signedCertificate', { code: envelope.certificateCode })}
            </span>
          )}
          {completedDay && (
            <span className="text-xs text-muted-foreground">{t('signedCompletedOn', { date: completedDay })}</span>
          )}
        </div>
        <Link
          to="/$slug/sign/envelopes/$id"
          params={{ slug, id: envelope.envelopeId }}
          className="inline-flex min-h-11 md:min-h-8 items-center text-xs font-medium text-link underline underline-offset-2 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          data-testid="quote-signed-envelope-link"
        >
          {t('viewSignedEnvelope')}
        </Link>
      </div>

      {showAccept && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="min-h-11 md:min-h-8"
            loading={accept.isPending}
            onClick={() => accept.mutate()}
            data-testid="quote-signed-accept"
          >
            {t('signedAcceptButton')}
          </Button>
          <span className="text-xs text-muted-foreground">
            {t('signedAcceptHint', { date: formatDate(defaultDate, locale) })}
          </span>
        </div>
      )}
      {accept.error && <ErrorText>{errorMessage(accept.error)}</ErrorText>}

      {isAccepted && activeOrder && (
        <div className="space-y-1.5 border-t border-success/25 pt-2">
          <div className="flex flex-wrap items-center gap-2">
            {activeOrder.number && (
              <span className="text-xs font-medium text-foreground" data-testid="quote-signed-order-number">
                {t('signedAcceptedOrder', { number: activeOrder.number })}
              </span>
            )}
            {canEdit && withFinance && !draft.hidden && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 md:min-h-8"
                loading={draft.invoice.isPending}
                disabled={draft.allSkipped}
                onClick={() => draft.invoice.mutate()}
                data-testid="quote-signed-invoice"
              >
                {t('signedInvoiceButton')}
              </Button>
            )}
          </div>
          {canEdit && withFinance && !draft.hidden && !draft.allSkipped && !draft.invoice.isSuccess && (
            <p className="text-xs text-muted-foreground">{t('signedInvoiceHint')}</p>
          )}
          {canEdit && withFinance && draft.partial && draft.open.length > 0 && !draft.invoice.isSuccess && (
            <p className="text-xs text-muted-foreground" data-testid="quote-signed-invoice-open-lines">
              {t('signedInvoiceOpenLines', { lines: draft.open.join(', ') })}
            </p>
          )}
          {canEdit && withFinance && !draft.invoice.isSuccess && (
            draft.allSkipped ? (
              <p className="text-xs text-muted-foreground">{t('signedInvoiceAllDiscounted')}</p>
            ) : draft.skipped.length > 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="quote-signed-invoice-discounted">
                {t('signedInvoiceDiscounted', { lines: draft.skipped.join(', ') })}
              </p>
            ) : null
          )}
          {canEdit && withFinance && draft.hidden && !draft.invoice.isSuccess && (
            <p className="text-xs text-muted-foreground" data-testid="quote-signed-invoice-already">
              {t('signedInvoiceAlreadyMade')}{' '}
              <Link
                to="/$slug/sales-invoices"
                params={{ slug }}
                className="inline-flex min-h-11 md:min-h-0 items-center text-link hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                {t('signedInvoiceOpen')}
              </Link>
            </p>
          )}
          {draft.invoice.isSuccess && (
            <p className="text-xs text-foreground" data-testid="quote-signed-invoice-done">
              {t('signedInvoiceDone')}{' '}
              {draft.invoice.data.skipped.length > 0
                ? `${t('signedInvoiceDiscounted', { lines: draft.invoice.data.skipped.join(', ') })} `
                : ''}
              <Link
                to="/$slug/sales-invoices"
                params={{ slug }}
                className="inline-flex min-h-11 md:min-h-0 items-center text-link hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                {t('signedInvoiceOpen')}
              </Link>
            </p>
          )}
          {draft.invoice.error && <ErrorText>{errorMessage(draft.invoice.error)}</ErrorText>}
        </div>
      )}

      {projectsEnabled && (linkedProject || (canEdit && onCreateProject)) && (
        <div className="flex flex-wrap items-center gap-2 border-t border-success/25 pt-2">
          {linkedProject ? (
            <Link
              to="/$slug/projects/$id"
              params={{ slug, id: linkedProject.id }}
              className="inline-flex min-h-11 md:min-h-8 items-center justify-center rounded-md border border-border bg-background px-3 py-1 text-xs font-medium text-foreground hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              data-testid="quote-signed-open-project"
            >
              {tProjectKickoff('openProject')}
            </Link>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 md:min-h-8"
              onClick={onCreateProject}
              data-testid="quote-signed-create-project"
            >
              {tProjectKickoff('createProject')}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

function QuoteSignedBannerOwn(props: Omit<QuoteSignedBannerProps, 'envelope' | 'signEnabled'>) {
  const ownQuery = useQuoteEnvelopeQuery(props.quote.id, true);
  const envelope = ownQuery.data?.items.find((item) => item.sourceId === props.quote.id) ?? null;
  if (!isCompletedSignQuoteBannerVisible(props.quote, envelope, true)) return null;
  return (
    <QuoteSignedBannerView
      quote={props.quote}
      canEdit={props.canEdit}
      envelope={envelope}
      confirmedOrder={props.confirmedOrder}
      heldLines={props.heldLines}
      onAccepted={props.onAccepted}
      projectsEnabled={props.projectsEnabled}
      linkedProject={props.linkedProject}
      onCreateProject={props.onCreateProject}
    />
  );
}

export function QuoteSignedBanner(props: QuoteSignedBannerProps) {
  const orgSignEnabled = useSignAppEnabled(props.signEnabled === undefined);
  const signEnabled = props.signEnabled ?? orgSignEnabled;
  if (!signEnabled) return null;
  if (props.envelope !== undefined) {
    if (!isCompletedSignQuoteBannerVisible(props.quote, props.envelope, signEnabled)) {
      return null;
    }
    return (
      <QuoteSignedBannerView
        quote={props.quote}
        canEdit={props.canEdit}
        envelope={props.envelope}
        confirmedOrder={props.confirmedOrder}
        heldLines={props.heldLines}
        onAccepted={props.onAccepted}
        projectsEnabled={props.projectsEnabled}
        linkedProject={props.linkedProject}
        onCreateProject={props.onCreateProject}
      />
    );
  }
  return (
    <QuoteSignedBannerOwn
      quote={props.quote}
      canEdit={props.canEdit}
      confirmedOrder={props.confirmedOrder}
      heldLines={props.heldLines}
      onAccepted={props.onAccepted}
      projectsEnabled={props.projectsEnabled}
      linkedProject={props.linkedProject}
      onCreateProject={props.onCreateProject}
    />
  );
}
