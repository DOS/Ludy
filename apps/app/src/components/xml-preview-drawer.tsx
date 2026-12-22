// SPDX-License-Identifier: AGPL-3.0-only
// XSS-safe Slide-Over XML & Document Preview Drawer (Wave 66a, issue #7989, Refs #7895; Wave 68d, Refs #8068).
// - Renders structured invoice cards strictly via React JSX text nodes (no raw HTML injection or XSLT).
// - Secondary "XML gốc" tab displays escaped plain text inside <pre><code>, capped at 512 KB, with client-side search.
// - Detects ND123 <TTHDLQuan> adjustment/replacement & <TChat=3> trade discount lines and matches original ledger documents
//   strictly read-only for human-approved review (never auto-posts).
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { IntakeExtractedPreviewContract } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { CodeText, Empty, ErrorText, MoneyText, PeekSheet, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, fetchFile, orpc } from '../lib/api.ts';
import {
  detectPreviewAdjustmentKind,
  isXmlInvoiceFile,
  parseEInvoiceXmlPreview,
  type EInvoiceXmlPreview,
} from '../lib/einvoice-xml-preview.ts';
import {
  XML_PREVIEW_MAX_BYTES,
  capXmlForDisplay,
  filterXmlLines,
  resolvePreviewFileTypeBadgeKey,
} from '../lib/xml-preview-helpers.ts';

export { XML_PREVIEW_MAX_BYTES, capXmlForDisplay, filterXmlLines, resolvePreviewFileTypeBadgeKey };

export interface XmlPreviewDrawerProps {
  open: boolean;
  onClose: () => void;
  fileId: string | null;
  filename: string;
  contentType: string;
  extractedPreview?: IntakeExtractedPreviewContract | null | undefined;
  legalEntityId?: string | undefined;
}

export function XmlPreviewDrawer({
  open,
  onClose,
  fileId,
  filename,
  contentType,
  extractedPreview,
  legalEntityId,
}: XmlPreviewDrawerProps) {
  const t = useTranslations('financeIntake');
  const f = useFormat();
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };
  const [rawXml, setRawXml] = useState<string | null>(null);
  const [blobTruncated, setBlobTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  const isXml = isXmlInvoiceFile({ filename, contentType });
  const fileTypeKey = resolvePreviewFileTypeBadgeKey({ isXml, contentType, filename });

  useEffect(() => {
    if (!open || !fileId || !isXml) {
      setRawXml(null);
      setBlobTruncated(false);
      setLoadError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setBlobTruncated(false);
    setLoadError(null);
    void fetchFile(fileId)
      .then(async (blob) => {
        const oversized = blob.size > XML_PREVIEW_MAX_BYTES;
        const text = oversized ? await blob.slice(0, XML_PREVIEW_MAX_BYTES).text() : await blob.text();
        return { text, oversized };
      })
      .then(({ text, oversized }) => {
        if (!cancelled) {
          setRawXml(text);
          setBlobTruncated(oversized);
        }
      })
      .catch((err) => {
        if (!cancelled) setLoadError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, fileId, isXml]);

  const parsedXml: EInvoiceXmlPreview | null = useMemo(() => {
    if (!rawXml) return null;
    return parseEInvoiceXmlPreview(rawXml);
  }, [rawXml]);

  const cappedXml = useMemo(() => (rawXml ? capXmlForDisplay(rawXml) : null), [rawXml]);
  const filteredXml = useMemo(
    () => (cappedXml ? filterXmlLines(cappedXml.text, searchQuery) : null),
    [cappedXml, searchQuery],
  );

  const series = parsedXml?.series || extractedPreview?.series || '';
  const number = parsedXml?.number || extractedPreview?.number || '';
  const issueDate = parsedXml?.issueDate || extractedPreview?.issueDate || '';
  const sellerName = parsedXml?.seller.name || extractedPreview?.sellerName || '';
  const sellerTax = parsedXml?.seller.taxCode || extractedPreview?.sellerTaxCode || '';
  const sellerAddr = parsedXml?.seller.address || '';
  const buyerName = parsedXml?.buyer.name || extractedPreview?.buyerName || '';
  const buyerTax = parsedXml?.buyer.taxCode || extractedPreview?.buyerTaxCode || '';
  const buyerAddr = parsedXml?.buyer.address || '';
  const subtotal = parsedXml?.subtotal || extractedPreview?.subtotal || '';
  const vatAmount = parsedXml?.vatAmount || extractedPreview?.vatAmount || '';
  const total = parsedXml?.total || extractedPreview?.total || '';
  const previewCurrency = parsedXml?.currency || extractedPreview?.currency || 'VND';
  const taxAuthorityCode = extractedPreview?.taxAuthorityCode || '';
  const hasStructured = Boolean(parsedXml || extractedPreview?.series || extractedPreview?.sellerName || extractedPreview?.total);

  const relatedInvoice = parsedXml?.relatedInvoice ?? null;
  const tradeDiscountLineCount = parsedXml?.tradeDiscountLineCount ?? 0;
  const hasAdjustmentSignal = Boolean(relatedInvoice || tradeDiscountLineCount > 0);
  const adjustmentKind = useMemo(() => (parsedXml ? detectPreviewAdjustmentKind(parsedXml) : null), [parsedXml]);

  const matchQuery = useQuery({
    ...orpc.financeIntake.matchInvoiceAdjustment.queryOptions({
      input: {
        legalEntityId,
        relatedSeries: relatedInvoice?.series || undefined,
        relatedNumber: relatedInvoice?.number || '0',
        sellerTaxCode: sellerTax || undefined,
        adjustmentKind: adjustmentKind ?? 'adjustment_decrease',
        netSubtotal: subtotal || undefined,
        netVat: vatAmount || undefined,
        netTotal: total || undefined,
      },
    }),
    enabled: open && Boolean(relatedInvoice?.number) && adjustmentKind !== null,
  });

  return (
    <PeekSheet
      open={open}
      onClose={onClose}
      peekId={fileId ?? 'xml-preview'}
      title={filename}
      description={t('drawer.subtitle')}
      size="wide"
      data-testid="xml-preview-drawer"
      badges={
        <>
          <Badge variant={isXml ? 'secondary' : 'outline'} data-testid="xml-preview-file-type-badge">
            {t(`drawer.fileTypes.${fileTypeKey}`)}
          </Badge>
          {relatedInvoice?.kind === 'replacement' ? (
            <Badge variant="warning">{t('drawer.badgeReplacement')}</Badge>
          ) : relatedInvoice?.kind === 'adjustment' ? (
            <Badge variant="warning">{t('drawer.badgeAdjustment')}</Badge>
          ) : null}
          {tradeDiscountLineCount > 0 ? (
            <Badge variant="secondary">{t('drawer.badgeTradeDiscount')}</Badge>
          ) : null}
          {extractedPreview?.signatureVerified === true ? (
            <Badge variant="success">{t('drawer.signatureValid')}</Badge>
          ) : extractedPreview?.signatureVerified === false ? (
            <Badge variant="destructive">{t('drawer.signatureInvalid')}</Badge>
          ) : null}
        </>
      }
    >
      <div className="space-y-4">
        {loadError ? <ErrorText>{loadError}</ErrorText> : null}
        {loading ? (
          <TableSkeleton rows={4} columns={2} />
        ) : (
          <Tabs defaultValue="structured">
            <TabsList>
              <TabsTrigger value="structured" className="min-h-11">
                {t('drawer.tabStructured')}
              </TabsTrigger>
              {isXml ? (
                <TabsTrigger value="raw" className="min-h-11">
                  {t('drawer.tabRawXml')}
                </TabsTrigger>
              ) : null}
            </TabsList>

            <TabsContent value="structured" className="space-y-4 pt-3">
              {hasAdjustmentSignal ? (
                <Card data-testid="xml-adjustment-match-card">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">{t('drawer.linkedInvoiceTitle')}</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm">
                    {relatedInvoice ? (
                      <div className="flex flex-wrap items-center gap-2 text-xs text-subtle-foreground">
                        <span>{t('drawer.relatedRefLabel')}:</span>
                        <CodeText>
                          {[relatedInvoice.series, relatedInvoice.number].filter(Boolean).join(' / ') || '-'}
                        </CodeText>
                        {relatedInvoice.issueDate ? (
                          <span className="tabular-nums">({relatedInvoice.issueDate})</span>
                        ) : null}
                      </div>
                    ) : null}

                    {tradeDiscountLineCount > 0 ? (
                      <p className="text-xs text-subtle-foreground">
                        {t('drawer.tradeDiscountDetected', { count: String(tradeDiscountLineCount) })}
                      </p>
                    ) : null}

                    {relatedInvoice?.number ? (
                      matchQuery.isLoading ? (
                        <p className="text-xs text-subtle-foreground">{t('drawer.matchingOriginal')}</p>
                      ) : matchQuery.isError ? (
                        <ErrorText>{errorMessage(matchQuery.error)}</ErrorText>
                      ) : matchQuery.data ? (
                        <div className="space-y-2">
                          <p className="text-xs font-medium text-foreground">
                            {matchQuery.data.matchStatus === 'matched'
                              ? t('drawer.originalMatched')
                              : matchQuery.data.matchStatus === 'ambiguous'
                                ? t('drawer.originalAmbiguous')
                                : t('drawer.originalNotFound')}
                          </p>

                          {matchQuery.data.candidates.length > 0 ? (
                            <ul className="space-y-2">
                              {matchQuery.data.candidates.map((cand) => (
                                <li
                                  key={cand.documentId}
                                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 p-2.5"
                                >
                                  <div className="space-y-0.5">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <CodeText>
                                        {[cand.invoiceSeries, cand.invoiceNumber].filter(Boolean).join(' / ')}
                                      </CodeText>
                                      <span className="text-xs tabular-nums text-subtle-foreground">
                                        {cand.invoiceDate}
                                      </span>
                                      <Badge variant={cand.status === 'posted' ? 'success' : 'outline'}>
                                        {cand.status === 'posted' ? t('drawer.statusPosted') : t('drawer.statusVoided')}
                                      </Badge>
                                    </div>
                                    <div className="text-xs text-subtle-foreground">
                                      {cand.counterpartyName || '-'} ·{' '}
                                      <MoneyText>{f.money(cand.totalAmount)}</MoneyText>
                                    </div>
                                  </div>
                                  {slug ? (
                                    <Link
                                      to="/$slug/documents"
                                      params={{ slug }}
                                      search={{ q: cand.invoiceNumber }}
                                      onClick={onClose}
                                      className="inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    >
                                      {t('drawer.inspectOriginalBtn')}
                                    </Link>
                                  ) : null}
                                </li>
                              ))}
                            </ul>
                          ) : null}

                          <p className="text-xs text-subtle-foreground">{matchQuery.data.recommendedActionVi}</p>
                        </div>
                      ) : null
                    ) : null}

                    <p className="text-xs text-subtle-foreground">{t('drawer.humanApprovalNote')}</p>
                  </CardContent>
                </Card>
              ) : null}

              {hasStructured ? (
                <>
                  <dl className="grid gap-3 rounded-lg border border-border bg-card p-3 text-sm sm:grid-cols-2">
                    <div>
                      <dt className="text-xs text-subtle-foreground">{t('drawer.invoiceNo')}</dt>
                      <dd className="font-medium text-foreground">
                        <CodeText>{[series, number].filter(Boolean).join(' / ') || '-'}</CodeText>
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-subtle-foreground">{t('drawer.issueDate')}</dt>
                      <dd className="tabular-nums text-foreground">{issueDate || '-'}</dd>
                    </div>
                    {taxAuthorityCode ? (
                      <div className="sm:col-span-2">
                        <dt className="text-xs text-subtle-foreground">{t('drawer.cqtCode')}</dt>
                        <dd>
                          <CodeText>{taxAuthorityCode}</CodeText>
                        </dd>
                      </div>
                    ) : null}
                    <div>
                      <dt className="text-xs text-subtle-foreground">{t('drawer.seller')}</dt>
                      <dd className="font-medium text-foreground">{sellerName || '-'}</dd>
                      {sellerTax ? (
                        <dd className="text-xs text-subtle-foreground">
                          <CodeText>{sellerTax}</CodeText>
                        </dd>
                      ) : null}
                      {sellerAddr ? <dd className="text-xs text-subtle-foreground">{sellerAddr}</dd> : null}
                    </div>
                    <div>
                      <dt className="text-xs text-subtle-foreground">{t('drawer.buyer')}</dt>
                      <dd className="font-medium text-foreground">{buyerName || '-'}</dd>
                      {buyerTax ? (
                        <dd className="text-xs text-subtle-foreground">
                          <CodeText>{buyerTax}</CodeText>
                        </dd>
                      ) : null}
                      {buyerAddr ? <dd className="text-xs text-subtle-foreground">{buyerAddr}</dd> : null}
                    </div>
                  </dl>

                  {parsedXml && parsedXml.lines.length > 0 ? (
                    <div className="overflow-x-auto rounded-lg border border-border">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>#</TableHead>
                            <TableHead>{t('drawer.lineDesc')}</TableHead>
                            <TableHead>{t('drawer.lineQty')}</TableHead>
                            <TableHead>{t('drawer.lineVat')}</TableHead>
                            <TableHead className="text-right">{t('drawer.lineAmount')}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {parsedXml.lines.map((line, idx) => (
                            <TableRow key={`${line.lineNo}-${idx}`}>
                              <TableCell className="tabular-nums">{line.lineNo}</TableCell>
                              <TableCell>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span>{line.description}</span>
                                  {line.isTradeDiscount ? (
                                    <Badge variant="secondary">{t('drawer.badgeTradeDiscount')}</Badge>
                                  ) : null}
                                </div>
                              </TableCell>
                              <TableCell className="tabular-nums">
                                {[line.quantity, line.unit].filter(Boolean).join(' ')}
                              </TableCell>
                              <TableCell className="tabular-nums">{line.vatRate || '-'}</TableCell>
                              <TableCell className="text-right tabular-nums">{line.amount || '-'}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  ) : null}

                  <dl className="grid gap-2 rounded-lg border border-border bg-card p-3 text-sm sm:grid-cols-3">
                    <div>
                      <dt className="text-xs text-subtle-foreground">{t('drawer.subtotal')}</dt>
                      <dd className="tabular-nums font-medium">
                        {subtotal ? <MoneyText>{f.money(subtotal, previewCurrency)}</MoneyText> : '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-subtle-foreground">{t('drawer.vatAmount')}</dt>
                      <dd className="tabular-nums font-medium">
                        {vatAmount ? <MoneyText>{f.money(vatAmount, previewCurrency)}</MoneyText> : '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-subtle-foreground">{t('drawer.total')}</dt>
                      <dd className="tabular-nums font-semibold">
                        {total ? <MoneyText>{f.money(total, previewCurrency)}</MoneyText> : '-'}
                      </dd>
                    </div>
                  </dl>
                </>
              ) : (
                <Empty title={t('drawer.noStructuredTitle')} hint={t('drawer.noStructuredHint')} />
              )}
            </TabsContent>

            {isXml ? (
              <TabsContent value="raw" className="space-y-3 pt-3">
                <div className="flex items-center gap-2">
                  <Input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t('drawer.searchXmlPlaceholder')}
                    aria-label={t('drawer.searchXmlPlaceholder')}
                    className="min-h-11"
                  />
                  {searchQuery.trim() && filteredXml ? (
                    <Badge variant="secondary">
                      {t('drawer.searchMatches', { count: String(filteredXml.matchCount) })}
                    </Badge>
                  ) : null}
                </div>
                {blobTruncated || cappedXml?.truncated ? (
                  <p className="text-xs text-subtle-foreground">{t('drawer.truncatedNotice')}</p>
                ) : null}
                <pre
                  className="max-h-[60vh] overflow-auto rounded-lg border border-border bg-muted p-3 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-all"
                  data-testid="xml-raw-code"
                >
                  <code>{filteredXml?.text ?? ''}</code>
                </pre>
              </TabsContent>
            ) : null}
          </Tabs>
        )}
      </div>
    </PeekSheet>
  );
}
