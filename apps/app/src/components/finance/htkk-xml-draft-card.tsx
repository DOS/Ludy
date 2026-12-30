// SPDX-License-Identifier: AGPL-3.0-only
// Standalone BAN NHAP HTKK XML draft card (01/CNKD & 03/TNDN only) plus read-only eTax email
// receipt match preview (Wave 39-4b, #13900).
// - Explicitly marks every XML as BAN NHAP (human review & manual USB-token signing required).
// - 05/QTT-TNCN HTKK XML is explicitly out of scope (#2535/#2536).
// - Zero GDT passwords/CAPTCHA (ADR-0036 O3); zero email-source weakening (#8257 upload-only).
// - Zero "Hoi Ly" UI; 44px minimum tap targets; zero horizontal overflow at 375px.
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  EtaxReceiptMatchPreviewOut,
  HtkkDraftCnkdAsk,
  HtkkDraftSupportedForm,
  HtkkDraftXmlOut,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage } from '../../lib/api.ts';
import { ErrorText } from '../ui.tsx';

export interface HtkkXmlDraftResultViewProps {
  result: HtkkDraftXmlOut;
  onDownload?: (() => void) | undefined;
}

export function HtkkXmlDraftResultView({ result, onDownload }: HtkkXmlDraftResultViewProps) {
  const t = useTranslations('htkkDraftSuite');
  const f = useFormat();

  if (result.status === 'no_data') {
    return (
      <Alert className="mt-3" role="status" data-testid="htkk-draft-no-data">
        <AlertDescription className="text-xs">{t('noData')}</AlertDescription>
      </Alert>
    );
  }

  if (result.status === 'blocked') {
    const reasonKey = result.blockReason ? `blockReasons.${result.blockReason}` : 'blockReasons.unknown';
    return (
      <Alert className="mt-3 border-warning/30 bg-warning/10" role="alert" data-testid="htkk-draft-blocked">
        <AlertDescription className="space-y-1 text-xs">
          <p className="font-semibold">{t('blockedTitle')}</p>
          <p>{t(reasonKey as Parameters<typeof t>[0])}</p>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="mt-3 space-y-2.5 rounded-lg border border-border bg-muted/30 p-3" data-testid="htkk-draft-result">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge variant="warning" className="h-auto whitespace-normal leading-snug" data-testid="htkk-draft-badge">
            {t('draftBadge')}
          </Badge>
          <span className="min-w-0 break-all font-mono text-xs font-medium text-foreground">
            {result.fileName ?? result.formCode}
          </span>
        </div>
        {onDownload && result.xmlContent && (
          <Button
            type="button"
            size="sm"
            className="h-auto min-h-11 max-w-full whitespace-normal py-2"
            onClick={onDownload}
            data-testid="htkk-draft-download-btn"
          >
            {t('downloadXml')}
          </Button>
        )}
      </div>

      <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <dt className="text-muted-foreground">{t('meta.period')}</dt>
          <dd className="mt-0.5 font-mono text-foreground tabular-nums">{result.periodLabel}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('meta.taxCode')}</dt>
          <dd className="mt-0.5 font-mono text-foreground tabular-nums">{result.taxCode ?? '-'}</dd>
        </div>
        {result.taxPayableAmount !== null && (
          <div>
            <dt className="text-muted-foreground">{t('meta.taxPayable')}</dt>
            <dd className="mt-0.5 font-mono font-semibold text-foreground tabular-nums">
              {f.money(result.taxPayableAmount, 'VND')}
            </dd>
          </div>
        )}
        <div className="sm:col-span-2 lg:col-span-3">
          <dt className="text-muted-foreground">{t('meta.sha256')}</dt>
          <dd className="mt-0.5 break-all font-mono text-[11px] text-foreground">{result.xmlSha256 ?? '-'}</dd>
        </div>
      </dl>

      {result.form01TndnMemo && result.form01TndnMemo.rowCount > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="htkk-draft-01tndn-memo">
          {t('form01TndnMemo', {
            count: String(result.form01TndnMemo.rowCount),
            total: f.money(result.form01TndnMemo.totalAmount, 'VND'),
          })}
        </p>
      )}

      {result.warnings.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 text-xs text-warning" data-testid="htkk-draft-warnings">
          {result.warnings.map((w) => (
            <li key={w} className="break-words">
              {w}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function EtaxMatchPreviewResultView({ preview }: { preview: EtaxReceiptMatchPreviewOut }) {
  const t = useTranslations('htkkDraftSuite.etaxMatch');
  const f = useFormat();

  const statusVariant =
    preview.matchStatus === 'matched'
      ? 'success'
      : preview.matchStatus === 'rejected_notice'
        ? 'destructive'
        : preview.matchStatus === 'duplicate' || preview.matchStatus === 'partial_match'
          ? 'warning'
          : 'secondary';

  return (
    <div className="mt-3 space-y-2.5 rounded-lg border border-border bg-muted/30 p-3" data-testid="etax-match-result">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={statusVariant} className="h-auto whitespace-normal leading-snug" data-testid="etax-match-status">
          {t(`statuses.${preview.matchStatus}`)}
        </Badge>
        <Badge variant="outline" className="h-auto whitespace-normal leading-snug" data-testid="etax-match-notice-kind">
          {t(`noticeKinds.${preview.noticeKind}`)}
        </Badge>
        {preview.xxeBlocked && (
          <Badge variant="destructive" data-testid="etax-match-xxe-blocked">
            {t('xxeBlocked')}
          </Badge>
        )}
      </div>

      <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <dt className="text-muted-foreground">{t('fields.taxCode')}</dt>
          <dd className="mt-0.5 break-all font-mono text-foreground">
            {preview.parsedTaxCode ?? '-'} ({t(`checks.${preview.checks.taxCode}`)})
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('fields.period')}</dt>
          <dd className="mt-0.5 font-mono text-foreground tabular-nums">
            {preview.parsedPeriod ?? '-'} ({t(`checks.${preview.checks.period}`)})
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('fields.returnKind')}</dt>
          <dd className="mt-0.5 break-words font-mono text-foreground">
            {preview.parsedReturnKind ?? '-'} ({t(`checks.${preview.checks.returnKind}`)})
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('fields.amount')}</dt>
          <dd className="mt-0.5 font-mono text-foreground tabular-nums">
            {preview.parsedAmount ? f.money(preview.parsedAmount, 'VND') : '-'} ({t(`checks.${preview.checks.amount}`)})
          </dd>
        </div>
        {preview.amountDelta !== null && (
          <div>
            <dt className="text-muted-foreground">{t('fields.amountDelta')}</dt>
            <dd className="mt-0.5 font-mono text-foreground tabular-nums">
              {f.money(preview.amountDelta, 'VND')}
            </dd>
          </div>
        )}
        <div>
          <dt className="text-muted-foreground">{t('fields.duplicate')}</dt>
          <dd className="mt-0.5 text-foreground">{t(`duplicateChecks.${preview.checks.duplicate}`)}</dd>
        </div>
      </dl>

      {preview.warnings.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 text-xs text-warning" data-testid="etax-match-warnings">
          {preview.warnings.map((w, idx) => (
            <li key={`${idx}:${w}`} className="break-words">
              {w}
            </li>
          ))}
        </ul>
      )}

      <p className="text-xs text-muted-foreground" data-testid="etax-match-manual-upload-notice">
        {t('manualUploadOnly')}
      </p>
    </div>
  );
}

export interface HtkkXmlDraftCardProps {
  form: HtkkDraftSupportedForm;
  legalEntityId?: string | undefined;
  cnkdInput?: HtkkDraftCnkdAsk | undefined;
  citQuarter?: string | undefined;
  defaultPeriod?: string | undefined;
  defaultExpectedAmount?: string | undefined;
}

export function HtkkXmlDraftCard({
  form,
  legalEntityId,
  cnkdInput,
  citQuarter,
  defaultPeriod,
  defaultExpectedAmount,
}: HtkkXmlDraftCardProps) {
  const t = useTranslations('htkkDraftSuite');
  const rawTextId = useId();
  const subjectId = useId();
  const periodId = useId();
  const amountId = useId();

  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [draft, setDraft] = useState<HtkkDraftXmlOut | null>(null);

  const [rawText, setRawText] = useState('');
  const [subject, setSubject] = useState('');
  const [expectedPeriod, setExpectedPeriod] = useState(defaultPeriod ?? '');
  const [expectedAmount, setExpectedAmount] = useState(defaultExpectedAmount ?? '');
  const [matching, setMatching] = useState(false);
  const [matchError, setMatchError] = useState<string | null>(null);
  const [preview, setPreview] = useState<EtaxReceiptMatchPreviewOut | null>(null);

  const canGenerate = form === '01/CNKD' ? Boolean(cnkdInput) : Boolean(citQuarter);

  const handleGenerate = async () => {
    if (!canGenerate || generating) return;
    setGenerating(true);
    setGenError(null);
    try {
      const out =
        form === '01/CNKD' && cnkdInput
          ? await client.financeHtkkDraft.cnkd(cnkdInput)
          : await client.financeHtkkDraft.cit03({
              quarter: citQuarter!,
              ...(legalEntityId ? { legalEntityId } : {}),
            });
      setDraft(out);
    } catch (err) {
      setGenError(errorMessage(err));
    } finally {
      setGenerating(false);
    }
  };

  const handleDownload = () => {
    if (!draft?.xmlContent || !draft.fileName) return;
    const blob = new Blob([draft.xmlContent], { type: draft.contentType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = draft.fileName;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleMatch = async () => {
    if (matching) return;
    setMatching(true);
    setMatchError(null);
    try {
      const cleanAmount = expectedAmount.trim().replace(/[.,\s]/g, '');
      const out = await client.financeHtkkDraft.matchEtaxReceipt({
        rawText,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(subject.trim() ? { subject: subject.trim() } : {}),
        ...(expectedPeriod.trim() ? { expectedPeriod: expectedPeriod.trim() } : {}),
        expectedReturnKind: form === '01/CNKD' ? 'vat_01_cnkd' : 'cit_03_tndn',
        ...(cleanAmount && /^\d+$/.test(cleanAmount) ? { expectedAmount: cleanAmount } : {}),
      });
      setPreview(out);
    } catch (err) {
      setMatchError(errorMessage(err));
    } finally {
      setMatching(false);
    }
  };

  return (
    <Card
      padding="md"
      className="mt-4 min-w-0 max-w-full space-y-3 overflow-x-hidden"
      data-testid={`htkk-draft-card-${form === '01/CNKD' ? 'cnkd' : 'cit03'}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('title', { form })}</h3>
            <Badge variant="warning" className="h-auto whitespace-normal leading-snug">
              {t('draftBadge')}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('nonFilingNotice')}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-auto min-h-11 max-w-full shrink-0 whitespace-normal py-2"
          loading={generating}
          disabled={!canGenerate || generating}
          onClick={() => void handleGenerate()}
          data-testid="htkk-draft-generate-btn"
        >
          {t('generateButton', { form })}
        </Button>
      </div>

      <p className="text-xs text-subtle-foreground" data-testid="htkk-draft-out-of-scope">
        {t('outOfScopeNote')}
      </p>

      {genError && <ErrorText>{genError}</ErrorText>}
      {draft && <HtkkXmlDraftResultView result={draft} onDownload={handleDownload} />}

      <DisclosureCard
        title={t('etaxMatch.title')}
        summary={t('etaxMatch.summary')}
        data-testid="etax-match-disclosure"
      >
        <div className="min-w-0 space-y-3">
          <p className="text-xs text-muted-foreground">{t('etaxMatch.manualUploadOnly')}</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="min-w-0 space-y-1">
              <Label htmlFor={subjectId} className="text-xs">
                {t('etaxMatch.subjectLabel')}
              </Label>
              <Input
                id={subjectId}
                className="min-h-11 w-full min-w-0"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                data-testid="etax-match-subject-input"
              />
            </div>
            <div className="min-w-0 space-y-1">
              <Label htmlFor={periodId} className="text-xs">
                {t('etaxMatch.periodLabel')}
              </Label>
              <Input
                id={periodId}
                className="min-h-11 w-full min-w-0 font-mono"
                placeholder="2026-Q4"
                value={expectedPeriod}
                onChange={(e) => setExpectedPeriod(e.target.value)}
                data-testid="etax-match-period-input"
              />
            </div>
            <div className="min-w-0 space-y-1">
              <Label htmlFor={amountId} className="text-xs">
                {t('etaxMatch.amountLabel')}
              </Label>
              <Input
                id={amountId}
                className="min-h-11 w-full min-w-0 font-mono"
                inputMode="numeric"
                value={expectedAmount}
                onChange={(e) => setExpectedAmount(e.target.value)}
                data-testid="etax-match-amount-input"
              />
            </div>
          </div>
          <div className="min-w-0 space-y-1">
            <Label htmlFor={rawTextId} className="text-xs">
              {t('etaxMatch.rawTextLabel')}
            </Label>
            <Textarea
              id={rawTextId}
              rows={4}
              className="min-h-24 w-full min-w-0 font-mono text-xs"
              placeholder={t('etaxMatch.rawTextPlaceholder')}
              value={rawText}
              onChange={(e) => setRawText(e.target.value)}
              data-testid="etax-match-rawtext-input"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-auto min-h-11 max-w-full whitespace-normal py-2"
              loading={matching}
              disabled={matching}
              onClick={() => void handleMatch()}
              data-testid="etax-match-preview-btn"
            >
              {t('etaxMatch.previewButton')}
            </Button>
          </div>
          {matchError && <ErrorText>{matchError}</ErrorText>}
          {preview && <EtaxMatchPreviewResultView preview={preview} />}
        </div>
      </DisclosureCard>
    </Card>
  );
}
