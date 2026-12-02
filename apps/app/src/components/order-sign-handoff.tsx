// SPDX-License-Identifier: AGPL-3.0-only
// Browser-carried handoff from a confirmed CRM sales order to Ludy eSign (#5964 Slice 7c-1).
// Gated strictly on org Sign module enablement via useSignAppEnabled; CRM never writes ludy_sign directly.
import { useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { z } from 'zod';
import type { SalesOrderSummary, SignEnvelopeBySourceItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import {
  SIGN_STATUS_BADGE_VARIANT,
  createQuoteSignHandoffAttempt,
  resolveUnfinishedEnvelopeId,
  signEnvelopePollMs,
  useSignAppEnabled,
  type QuoteSignHandoffAttempt,
} from './quote-sign-handoff.tsx';
import { client, clientForOrg, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { buildSalesOrderFilename, buildSalesOrderPdfBytes } from '../lib/sales-order-pdf.ts';
import { uploadSignPdf } from '../lib/sign-api.ts';
import type { SignEnvelopeStatus } from '../lib/sign-fields.ts';

const RETRYABLE_ORDER_SIGN_STATUSES = new Set<SignEnvelopeStatus>(['voided', 'expired', 'declined']);
const zValidEmail = z.email().max(254);

export interface OrderSignHandoffProps {
  order: Pick<SalesOrderSummary, 'id' | 'number' | 'dealTitle' | 'buyerName' | 'status'>;
  canEdit: boolean;
  signEnabled?: boolean;
  envelope?: SignEnvelopeBySourceItem | null;
  envelopeLoading?: boolean;
}

export async function performOrderSignHandoff(params: {
  order: Pick<SalesOrderSummary, 'id' | 'number' | 'dealTitle' | 'buyerName' | 'status'>;
  slug: string;
  envelopeTitle: string;
  signerRoleLabel: string;
  navigate: (opts: { to: '/o/$slug/sign/envelopes/$id'; params: { slug: string; id: string } }) => unknown;
  attempt?: QuoteSignHandoffAttempt;
}): Promise<string> {
  const pinnedOrg = params.slug || (typeof getCurrentOrg === 'function' ? getCurrentOrg() : null) || null;
  const orgClient = pinnedOrg && typeof clientForOrg === 'function' ? clientForOrg(pinnedOrg) : client;
  const attempt = params.attempt ?? createQuoteSignHandoffAttempt();
  attempt.orgSlug ??= pinnedOrg;
  attempt.envelopeTitle ??= params.envelopeTitle.trim().slice(0, 300);

  const detail = await orgClient.crm.salesOrders.get({ orderId: params.order.id });
  if (!attempt.sourceFileId) {
    const pdfBytes = buildSalesOrderPdfBytes(detail);
    const filename = buildSalesOrderFilename(detail.number, detail.id);
    const pdfBuffer = new ArrayBuffer(pdfBytes.byteLength);
    new Uint8Array(pdfBuffer).set(pdfBytes);
    const pdfFile = new File([pdfBuffer], filename, { type: 'application/pdf' });
    const uploaded = await uploadSignPdf(pdfFile, pinnedOrg ?? undefined);
    attempt.sourceFileId = uploaded.fileId;
  }

  let attemptedCreateOrSigner = false;
  try {
    if (!attempt.envelopeId) {
      attemptedCreateOrSigner = true;
      attempt.pendingCreate = true;
      const created = await orgClient.sign.envelope.create({
        title: attempt.envelopeTitle,
        sourceKind: 'crm_order',
        sourceId: params.order.id,
        sourceFileId: attempt.sourceFileId,
        idempotencyKey: attempt.envelopeCreateKey,
      });
      attempt.envelopeId = created.envelopeId;
      attempt.pendingCreate = false;
    }

    if (!attempt.signerAdded) {
      attemptedCreateOrSigner = true;
      const buyerName = (detail.buyer?.name || detail.buyerName || params.order.buyerName || '').trim().slice(0, 200);
      const rawEmail = detail.buyer?.email?.trim() ?? '';
      const buyerEmail = rawEmail && zValidEmail.safeParse(rawEmail).success ? rawEmail : null;
      if (buyerName) {
        await orgClient.sign.signer.add({
          envelopeId: attempt.envelopeId,
          routingOrder: 1,
          signerRole: 'signer',
          roleLabel: params.signerRoleLabel,
          name: buyerName,
          ...(buyerEmail ? { email: buyerEmail } : {}),
          deliveryMode: buyerEmail ? 'email' : 'link',
          requireEmailOtp: false,
          idempotencyKey: attempt.signerAddKey,
        });
      }
      attempt.signerAdded = true;
    }
  } finally {
    if (attemptedCreateOrSigner) {
      await queryClient.invalidateQueries({ queryKey: orpc.sign.envelope.by_source.key() });
      await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
    }
  }

  const envelopeId = attempt.envelopeId;
  if (params.slug) {
    await params.navigate({ to: '/o/$slug/sign/envelopes/$id', params: { slug: params.slug, id: envelopeId } });
  }
  return envelopeId;
}

function OrderSignHandoffView({
  order,
  canEdit,
  envelope,
  envelopeLoading,
}: {
  order: Pick<SalesOrderSummary, 'id' | 'number' | 'dealTitle' | 'buyerName' | 'status'>;
  canEdit: boolean;
  envelope: SignEnvelopeBySourceItem | null;
  envelopeLoading: boolean;
}) {
  const t = useTranslations('quotes.orders.sign');
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const resolvedSlug = slug ?? '';
  const navigate = useNavigate();

  const [unfinished, setUnfinished] = useState<{
    key: string;
    envelopeId: string | null;
    pendingCreate: boolean;
    priorEnvelopeId: string | null;
  } | null>(null);
  const attemptRef = useRef<{ key: string; attempt: QuoteSignHandoffAttempt } | null>(null);

  // Keep attemptKey tied solely to order.id so retrying after partial failure recovers the same draft envelope.
  const attemptKey = order.id;
  const unfinishedId = resolveUnfinishedEnvelopeId(unfinished, attemptKey, envelope);

  const handoff = useMutation({
    mutationFn: () => {
      const priorEnvelopeId = envelope?.envelopeId ?? null;
      if (attemptRef.current?.key !== attemptKey) {
        attemptRef.current = {
          key: attemptKey,
          attempt: createQuoteSignHandoffAttempt(priorEnvelopeId),
        };
      }
      const attempt = attemptRef.current.attempt;
      if (!attempt.envelopeId && unfinishedId) {
        attempt.envelopeId = unfinishedId;
      }
      const title = t('envelopeTitle', {
        number: order.number,
        deal: order.dealTitle || order.buyerName,
      });
      return performOrderSignHandoff({
        order,
        slug: resolvedSlug,
        envelopeTitle: title,
        signerRoleLabel: t('buyerRoleLabel'),
        navigate,
        attempt,
      });
    },
    onSuccess: () => {
      attemptRef.current = null;
      setUnfinished(null);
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

  const canStart =
    canEdit &&
    order.status === 'confirmed' &&
    !envelopeLoading &&
    (!envelope ||
      RETRYABLE_ORDER_SIGN_STATUSES.has(envelope.status) ||
      (unfinishedId !== null && envelope.envelopeId === unfinishedId && envelope.status === 'draft'));

  const statusText = envelope ? t(`status.${envelope.status}`) : null;

  return (
    <>
      {envelope && statusText ? (
        <Link
          to="/o/$slug/sign/envelopes/$id"
          params={{ slug: resolvedSlug, id: envelope.envelopeId }}
          aria-label={t('openLabel', { title: envelope.title, status: statusText })}
          className="inline-flex min-h-11 items-center rounded-4xl focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          data-testid="order-sign-status"
          data-status={envelope.status}
        >
          <Badge variant={SIGN_STATUS_BADGE_VARIANT[envelope.status]}>{statusText}</Badge>
        </Link>
      ) : null}
      {canStart ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11"
          loading={handoff.isPending}
          onClick={() => {
            if (!handoff.isPending) handoff.mutate();
          }}
          data-testid="order-send-esign"
        >
          {t('send')}
        </Button>
      ) : null}
      {handoff.error ? (
        <div className="w-full" data-testid="order-sign-error">
          <ErrorText>{errorMessage(handoff.error)}</ErrorText>
        </div>
      ) : null}
    </>
  );
}

function OrderSignHandoffOwn({
  order,
  canEdit,
  envelopeLoading,
}: {
  order: Pick<SalesOrderSummary, 'id' | 'number' | 'dealTitle' | 'buyerName' | 'status'>;
  canEdit: boolean;
  envelopeLoading?: boolean;
}) {
  const ownQuery = useQuery({
    ...orpc.sign.envelope.by_source.queryOptions({
      input: { sourceKind: 'crm_order', sourceIds: [order.id] },
    }),
    retry: false,
    refetchInterval: (query) => signEnvelopePollMs(query.state.data?.items),
  });
  const envelope: SignEnvelopeBySourceItem | null =
    ownQuery.data?.items.find((item) => item.sourceId === order.id) ?? null;

  return (
    <OrderSignHandoffView
      order={order}
      canEdit={canEdit}
      envelope={envelope}
      envelopeLoading={envelopeLoading ?? (ownQuery.isPending || ownQuery.isError)}
    />
  );
}

export function OrderSignHandoff(props: OrderSignHandoffProps) {
  const orgSignEnabled = useSignAppEnabled(props.signEnabled === undefined);
  const signEnabled = props.signEnabled ?? orgSignEnabled;
  if (!signEnabled || props.order.status !== 'confirmed') return null;
  if (props.envelope !== undefined) {
    return (
      <OrderSignHandoffView
        order={props.order}
        canEdit={props.canEdit}
        envelope={props.envelope}
        envelopeLoading={props.envelopeLoading ?? false}
      />
    );
  }
  return (
    <OrderSignHandoffOwn
      order={props.order}
      canEdit={props.canEdit}
      {...(props.envelopeLoading !== undefined ? { envelopeLoading: props.envelopeLoading } : {})}
    />
  );
}
