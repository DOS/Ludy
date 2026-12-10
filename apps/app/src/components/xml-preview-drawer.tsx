// SPDX-License-Identifier: AGPL-3.0-only
// XSS-safe Slide-Over XML & Document Preview Drawer (Wave 66a, issue #7989, Refs #7895).
// - Zero dangerouslySetInnerHTML, zero XSLT, zero unsandboxed iframe srcDoc.
// - Structured invoice card renders strictly via React JSX text nodes.
// - Secondary "XML gốc" tab displays escaped plain text inside <pre><code>, capped at 512 KB, with client-side search.
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { IntakeExtractedPreviewContract } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Input } from '@ludy/ui/components/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { CodeText, Empty, ErrorText, MoneyText, PeekSheet, Spinner } from './ui.tsx';
import { errorMessage, fetchFile } from '../lib/api.ts';
import { isXmlInvoiceFile, parseEInvoiceXmlPreview, type EInvoiceXmlPreview } from '../lib/einvoice-xml-preview.ts';

export const XML_PREVIEW_MAX_BYTES = 512 * 1024;

export interface XmlPreviewDrawerProps {
  open: boolean;
  onClose: () => void;
  fileId: string | null;
  filename: string;
  contentType: string;
  extractedPreview?: IntakeExtractedPreviewContract | null | undefined;
}

export function capXmlForDisplay(raw: string): { text: string; truncated: boolean } {
  if (raw.length <= XML_PREVIEW_MAX_BYTES) return { text: raw, truncated: false };
  return { text: raw.slice(0, XML_PREVIEW_MAX_BYTES), truncated: true };
}

export function filterXmlLines(raw: string, query: string): { text: string; matchCount: number } {
  const q = query.trim().toLowerCase();
  if (!q) return { text: raw, matchCount: 0 };
  const lines = raw.split('\n');
  const matched = lines.filter((line) => line.toLowerCase().includes(q));
  return { text: matched.join('\n'), matchCount: matched.length };
}

export function XmlPreviewDrawer({
  open,
  onClose,
  fileId,
  filename,
  contentType,
  extractedPreview,
}: XmlPreviewDrawerProps) {
  const t = useTranslations('financeIntake');
  const [rawXml, setRawXml] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  const isXml = isXmlInvoiceFile({ filename, contentType });

  useEffect(() => {
    if (!open || !fileId || !isXml) {
      setRawXml(null);
      setLoadError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void fetchFile(fileId)
      .then((blob) => blob.text())
      .then((text) => {
        if (!cancelled) setRawXml(text);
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
  const currency = parsedXml?.currency || extractedPreview?.currency || 'VND';
  const sellerName = parsedXml?.seller.name || extractedPreview?.sellerName || '';
  const sellerTax = parsedXml?.seller.taxCode || extractedPreview?.sellerTaxCode || '';
  const sellerAddr = parsedXml?.seller.address || '';
  const buyerName = parsedXml?.buyer.name || extractedPreview?.buyerName || '';
  const buyerTax = parsedXml?.buyer.taxCode || extractedPreview?.buyerTaxCode || '';
  const buyerAddr = parsedXml?.buyer.address || '';
  const subtotal = parsedXml?.subtotal || extractedPreview?.subtotal || '';
  const vatAmount = parsedXml?.vatAmount || extractedPreview?.vatAmount || '';
  const total = parsedXml?.total || extractedPreview?.total || '';
  const taxAuthorityCode = extractedPreview?.taxAuthorityCode || '';
  const hasStructured = Boolean(parsedXml || extractedPreview?.series || extractedPreview?.sellerName || extractedPreview?.total);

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
          {isXml ? <Badge variant="secondary">ND123 XML</Badge> : <Badge variant="outline">{contentType}</Badge>}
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
          <div className="flex items-center gap-2 py-8 text-sm text-subtle-foreground">
            <Spinner />
            <span>{t('drawer.loading')}</span>
          </div>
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
                              <TableCell>{line.description}</TableCell>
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
                        {subtotal ? <MoneyText value={subtotal} currency={currency} /> : '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-subtle-foreground">{t('drawer.vatAmount')}</dt>
                      <dd className="tabular-nums font-medium">
                        {vatAmount ? <MoneyText value={vatAmount} currency={currency} /> : '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-subtle-foreground">{t('drawer.total')}</dt>
                      <dd className="tabular-nums font-semibold">
                        {total ? <MoneyText value={total} currency={currency} /> : '-'}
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
                {cappedXml?.truncated ? (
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
