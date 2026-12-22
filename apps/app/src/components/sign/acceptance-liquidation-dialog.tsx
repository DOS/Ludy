// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Acceptance & Liquidation protocol draft dialog for completed eSign contracts (Slice 44, #8002).
// Pre-fills counterparties and VietQR installment settlement totals (Decimal arithmetic, 100% AI-off),
// renders a Unicode PDF (with offline A4 fallback), uploads it, creates a linked follow-up draft
// envelope with copied signers, and navigates to the new draft for human review before sending.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { vietnamToday } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import {
  SIGN_ACCEPTANCE_PROTOCOL_KINDS,
  buildAcceptanceProtocolDraftVariables,
  buildDefaultProtocolTitle,
  computeProtocolSettlementSummary,
  mapProtocolKindToRelationshipKind,
  resolveProtocolParties,
  type SignAcceptanceProtocolKind,
} from '../../lib/sign-acceptance-protocol.ts';
import { signApi, uploadSignPdf } from '../../lib/sign-api.ts';
import {
  base64ToPdfBytes,
  buildOfflineStarterContractPdfBytes,
  neutralizeClientContractText,
} from '../../lib/sign-starter-pdf.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

interface AcceptanceLiquidationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  envelope: {
    id: string;
    title: string;
    certificateCode?: string | null | undefined;
  };
  parentContractValueVnd: string | null;
  buyerName: string | null;
  buyerTaxCode: string | null;
  canEdit: boolean;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isClientRenderError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { status?: unknown; data?: { status?: unknown } };
  const status =
    typeof rec.status === 'number'
      ? rec.status
      : typeof rec.data?.status === 'number'
        ? rec.data.status
        : null;
  return status !== null && status >= 400 && status < 500;
}

export function AcceptanceLiquidationDialog({
  open,
  onOpenChange,
  slug,
  envelope,
  parentContractValueVnd,
  buyerName,
  buyerTaxCode,
  canEdit,
}: AcceptanceLiquidationDialogProps) {
  const t = useTranslations('sign.acceptanceProtocol');
  const f = useFormat();
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const navigate = useNavigate();
  const idPrefix = useId();
  const todayIso = useMemo(() => vietnamToday(), []);

  const [protocolKind, setProtocolKind] = useState<SignAcceptanceProtocolKind>('combined_acceptance_liquidation');
  const [title, setTitle] = useState(() =>
    buildDefaultProtocolTitle('combined_acceptance_liquidation', envelope.title, locale),
  );
  const [titleEdited, setTitleEdited] = useState(false);
  const [effectiveDate, setEffectiveDate] = useState(todayIso);
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setProtocolKind('combined_acceptance_liquidation');
      setTitle(buildDefaultProtocolTitle('combined_acceptance_liquidation', envelope.title, locale));
      setTitleEdited(false);
      setEffectiveDate(todayIso);
      setNotes('');
      setFormError(null);
    }
    wasOpenRef.current = open;
  }, [open, envelope.title, locale, todayIso]);

  const parentDetailQuery = useQuery({
    queryKey: ['sign', 'envelope', envelope.id],
    queryFn: () => signApi.getEnvelope(envelope.id),
    enabled: open,
    retry: false,
  });

  const installmentsQuery = useQuery({
    queryKey: ['sign', 'installments', envelope.id],
    queryFn: () => signApi.listInstallments(envelope.id),
    enabled: open,
    retry: false,
  });

  const parentSigners = useMemo(() => {
    const raw = parentDetailQuery.data?.signers;
    if (!Array.isArray(raw)) return [];
    return raw.map((s) => ({ name: s.name, roleLabel: s.roleLabel }));
  }, [parentDetailQuery.data]);

  const settlement = useMemo(
    () =>
      computeProtocolSettlementSummary({
        parentContractValueVnd,
        installments: installmentsQuery.data?.items ?? [],
        todayIso,
      }),
    [parentContractValueVnd, installmentsQuery.data?.items, todayIso],
  );

  const parties = useMemo(
    () =>
      resolveProtocolParties({
        signers: parentSigners,
        buyerName,
        buyerTaxCode,
        locale,
      }),
    [parentSigners, buyerName, buyerTaxCode, locale],
  );

  const handleKindSelect = (nextKind: SignAcceptanceProtocolKind) => {
    setProtocolKind(nextKind);
    setFormError(null);
    if (!titleEdited) {
      setTitle(buildDefaultProtocolTitle(nextKind, envelope.title, locale));
    }
  };

  const createMutation = useMutation({
    mutationFn: async () => {
      setFormError(null);
      const cleanTitle = neutralizeClientContractText(title).slice(0, 280);
      if (!cleanTitle) {
        throw new Error(t('validationTitleRequired'));
      }
      const cleanDate = effectiveDate.trim();
      if (!ISO_DATE_RE.test(cleanDate)) {
        throw new Error(t('validationDateInvalid'));
      }

      const draftVars = buildAcceptanceProtocolDraftVariables({
        protocolKind,
        parentTitle: envelope.title,
        parentCertificateCode: envelope.certificateCode ?? null,
        effectiveDate: cleanDate,
        signers: parentSigners,
        buyerName,
        buyerTaxCode,
        settlement,
        notes,
        locale,
      });

      let pdfBytes: Uint8Array;
      let filename = `${protocolKind}-${cleanDate}.pdf`;
      try {
        const rendered = await signApi.renderStarterContractPdf(draftVars);
        pdfBytes = base64ToPdfBytes(rendered.pdfBase64);
        filename = rendered.filename;
      } catch (err) {
        if (isClientRenderError(err)) {
          throw err;
        }
        pdfBytes = buildOfflineStarterContractPdfBytes(draftVars);
      }

      const copy = new Uint8Array(pdfBytes.byteLength);
      copy.set(pdfBytes);
      const pdfFile = new File([copy], filename, { type: 'application/pdf' });
      const uploaded = await uploadSignPdf(pdfFile);

      const cleanNotes = neutralizeClientContractText(notes).slice(0, 1000);
      const created = await signApi.createFollowupEnvelope({
        parentEnvelopeId: envelope.id,
        relationshipKind: mapProtocolKindToRelationshipKind(protocolKind),
        title: cleanTitle,
        ...(cleanNotes ? { message: cleanNotes } : {}),
        sourceFileId: uploaded.fileId,
        copySigners: true,
      });

      return created.envelopeId;
    },
    onSuccess: async (envelopeId) => {
      await queryClient.invalidateQueries({ queryKey: ['sign'] });
      toast(t('createdToast'), 'success');
      onOpenChange(false);
      void navigate({
        to: '/$slug/sign/envelopes/$id',
        params: { slug, id: envelopeId },
      });
    },
    onError: (err) => {
      const msg = errorMessage(err);
      setFormError(msg);
      toast(msg, 'error');
    },
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canEdit || createMutation.isPending) return;
    createMutation.mutate();
  };

  const titleInputId = `${idPrefix}-title`;
  const dateInputId = `${idPrefix}-date`;
  const notesInputId = `${idPrefix}-notes`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-xl"
        closeLabel={t('cancelButton')}
        data-testid="acceptance-liquidation-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogSubtitle')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3 text-xs">
          {formError ? <ErrorText>{formError}</ErrorText> : null}

          <div className="space-y-1.5" role="group" aria-label={t('modeLabel')}>
            <span className="font-medium text-foreground">{t('modeLabel')}</span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {SIGN_ACCEPTANCE_PROTOCOL_KINDS.map((kind) => (
                <Button
                  key={kind}
                  type="button"
                  size="sm"
                  variant={protocolKind === kind ? 'default' : 'outline'}
                  aria-pressed={protocolKind === kind}
                  className="min-h-11 whitespace-normal text-center text-xs leading-tight"
                  onClick={() => handleKindSelect(kind)}
                  data-testid={`acceptance-protocol-mode-${kind}`}
                >
                  {t(`modes.${kind}`)}
                </Button>
              ))}
            </div>
          </div>

          <dl
            className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2.5"
            data-testid="acceptance-protocol-summary"
          >
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('parentContractLabel')}</dt>
              <dd className="text-right font-medium text-foreground">{envelope.title}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('partyALabel')}</dt>
              <dd className="text-right text-foreground">{parties.partyA.name}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('partyBLabel')}</dt>
              <dd className="text-right text-foreground">
                {parties.partyB.name}
                {parties.partyB.taxCode ? ` (MST ${parties.partyB.taxCode})` : ''}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-2 border-t border-border/60 pt-1.5">
              <dt className="text-muted-foreground">{t('totalValueLabel')}</dt>
              <dd
                className="font-sans font-semibold tabular-nums whitespace-nowrap text-foreground"
                data-testid="acceptance-protocol-total"
              >
                {f.money(settlement.totalValueVnd, 'VND')}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('paidAmountLabel')}</dt>
              <dd
                className="font-sans tabular-nums whitespace-nowrap text-foreground"
                data-testid="acceptance-protocol-paid"
              >
                {f.money(settlement.paidAmountVnd, 'VND')}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="font-medium text-foreground">{t('remainingAmountLabel')}</dt>
              <dd
                className="font-sans font-semibold tabular-nums whitespace-nowrap text-foreground"
                data-testid="acceptance-protocol-remaining"
              >
                {f.money(settlement.remainingAmountVnd, 'VND')}
              </dd>
            </div>
            {settlement.hasInstallments ? (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <Badge variant={settlement.fullySettled ? 'success' : 'secondary'}>
                  {t('installmentCounts', {
                    paid: String(settlement.paidCount),
                    pending: String(settlement.pendingCount),
                  })}
                </Badge>
                {settlement.overdueCount > 0 ? (
                  <Badge variant="destructive">
                    {t('overdueCountBadge', { count: String(settlement.overdueCount) })}
                  </Badge>
                ) : null}
              </div>
            ) : null}
          </dl>

          <div className="space-y-1">
            <Label htmlFor={titleInputId} className="text-xs">
              {t('titleLabel')}
            </Label>
            <Input
              id={titleInputId}
              value={title}
              className="max-md:min-h-11 text-xs"
              onChange={(e) => {
                setTitle(e.target.value);
                setTitleEdited(true);
              }}
              data-testid="acceptance-protocol-title-input"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor={dateInputId} className="text-xs">
              {t('dateLabel')}
            </Label>
            <Input
              id={dateInputId}
              type="date"
              value={effectiveDate}
              className="max-md:min-h-11 text-xs"
              onChange={(e) => setEffectiveDate(e.target.value)}
              data-testid="acceptance-protocol-date-input"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor={notesInputId} className="text-xs">
              {t('notesLabel')}
            </Label>
            <Textarea
              id={notesInputId}
              rows={3}
              value={notes}
              placeholder={t('notesPlaceholder')}
              className="text-xs"
              onChange={(e) => setNotes(e.target.value)}
              data-testid="acceptance-protocol-notes-input"
            />
          </div>

          <p className="text-muted-foreground">{t('draftReviewNote')}</p>

          <DialogFooter className="gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
              data-testid="acceptance-protocol-cancel-btn"
            >
              {t('cancelButton')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={!canEdit}
              loading={createMutation.isPending}
              data-testid="acceptance-protocol-submit-btn"
            >
              {createMutation.isPending ? t('creatingButton') : t('createButton')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
