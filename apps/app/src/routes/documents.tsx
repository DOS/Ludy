import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { useDeferredValue, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { z } from 'zod';
import { UNCLASSIFIED_ACCOUNT_CODE, type zPurchaseDocument } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { RecordNotesPanel, notesInstalled } from '../components/notes-panel.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import { CodeText, DataTable, Empty, ErrorText, LoadError, MoneyText, PageHeader, PeekSheet, TableSkeleton } from '../components/ui.tsx';
import { errorMessage, fetchFile, orpc } from '../lib/api.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import { isXmlInvoiceFile, parseEInvoiceXmlPreview, type EInvoiceXmlPreview } from '../lib/einvoice-xml-preview.ts';
import { useFormat } from '../i18n/provider.tsx';
import { useListPeekNav } from '../lib/list-peek-nav.ts';
import { installedModules } from '../lib/org-modules.ts';
import { proposalSource } from '../lib/proposed-by.ts';
import { documentNumber, matchesDocument } from '../lib/search.ts';
import { InvoiceCorrections } from '../components/invoice-corrections.tsx';
import { VoucherPrintSheet } from '../components/voucher-print-sheet.tsx';

type PurchaseDocument = z.infer<typeof zPurchaseDocument>;

function DocumentStatusBadge({ d }: { d: PurchaseDocument }) {
  const t = useTranslations('documents');
  if (d.voided) {
    return (
      <Badge variant="destructive" title={t('voidReason', { reason: d.voided.reason })}>
        {t('status.voided')}
      </Badge>
    );
  }
  if (d.replacesDocumentId) {
    return <Badge variant="secondary">{t('status.rerecorded')}</Badge>;
  }
  return <Badge variant="success">{t('status.recorded')}</Badge>;
}

function DocumentPeekContent({
  doc,
  slug,
  notes,
  fileMeta,
  fileLoading,
  fileQueryError,
  xmlPreview,
  xmlLoading,
  proposal,
  journal,
  exportsList,
  fileError,
}: {
  doc: PurchaseDocument;
  slug: string;
  notes: boolean;
  fileMeta: { id: string; filename: string; contentType: string; version: number | null; createdAt: string; proposalId: string | null } | null;
  fileLoading: boolean;
  fileQueryError?: string | null;
  xmlPreview: EInvoiceXmlPreview | null;
  xmlLoading: boolean;
  proposal: {
    id: string;
    requestedByAgent: { name: string } | null;
    requestedByMcp?: { client: string; host: string; coworker?: 'gm' | 'finance' | 'sales' | 'marketing' | null | undefined } | null;
    extraction: { version: number; status: string } | null;
    payload: { lines: Array<{ account?: string; debitAccount?: string; accountRule?: { source: string } | null | undefined }> } | null;
  } | null;
  journal: { id: string; entryDate: string; description: string; lines: Array<{ lineNo: number; accountCode: string; accountName: string; debit: string; credit: string }> } | null;
  exportsList: ReadonlyArray<{ id: string; format: string; at: string; actorName: string | null }>;
  fileError: string | null;
}) {
  const t = useTranslations('documents');
  const ti = useTranslations('inboxDetail');
  const tn = useTranslations('notes');
  const f = useFormat();
  const name = documentNumber(doc);
  const ruleSource = proposal?.payload ? proposalSource(proposal.payload.lines, UNCLASSIFIED_ACCOUNT_CODE) : null;
  const extractionVersion = fileMeta?.version ?? proposal?.extraction?.version ?? null;
  const attributionSource = [
    ruleSource ? `${t('peek.provenanceRule')}: ${ti(`proposedBySource.${ruleSource}`)}` : null,
    extractionVersion !== null ? `${t('peek.extractionVersion')} #${extractionVersion}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="space-y-4">
      {fileError ? <ErrorText>{fileError}</ErrorText> : null}
      <dl className="grid gap-3 rounded-lg border border-border bg-card p-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs text-subtle-foreground">{t('columns.party')}</dt>
          <dd className="font-medium text-foreground">{doc.partyName}</dd>
        </div>
        <div>
          <dt className="text-xs text-subtle-foreground">{t('columns.issueDate')}</dt>
          <dd className="tabular-nums text-foreground">{f.date(doc.issueDate)}</dd>
        </div>
        {doc.direction === 'purchase' && doc.dueDate ? (
          <div>
            <dt className="text-xs text-subtle-foreground">{t('columns.dueDate')}</dt>
            <dd className="tabular-nums text-foreground" data-testid="document-peek-due-date">
              {f.date(doc.dueDate)}
            </dd>
          </div>
        ) : null}
        <div>
          <dt className="text-xs text-subtle-foreground">{t('columns.subtotal')}</dt>
          <dd className="tabular-nums text-foreground">{f.money(doc.subtotal)}</dd>
        </div>
        <div>
          <dt className="text-xs text-subtle-foreground">{t('columns.vat')}</dt>
          <dd className="tabular-nums text-foreground">{f.money(doc.vatAmount)}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-xs text-subtle-foreground">{t('columns.total')}</dt>
          <dd className="font-semibold tabular-nums text-foreground">
            {f.money(doc.total)}
            {doc.foreign && (
              <span className="block text-xs font-normal text-subtle-foreground">
                {t('foreign', { total: f.money(doc.foreign.total, doc.foreign.currency), rate: f.number(doc.foreign.rate) })}
              </span>
            )}
          </dd>
        </div>
      </dl>

      {doc.voided && (
        <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {t('voidReason', { reason: doc.voided.reason })}
        </p>
      )}

      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-muted-foreground">{t('peek.fileSection')}</h3>
        {doc.sourceFileId === null ? (
          <p className="text-xs text-subtle-foreground">{t('peek.noSourceFile')}</p>
        ) : fileLoading ? (
          <TableSkeleton columns={2} rows={2} />
        ) : fileMeta ? (
          <dl className="grid gap-2 rounded-lg border border-border bg-card p-3 text-xs sm:grid-cols-2">
            <div className="sm:col-span-2">
              <dt className="text-subtle-foreground">{t('peek.fileName')}</dt>
              <dd className="font-mono break-all text-foreground">{fileMeta.filename}</dd>
            </div>
            <div>
              <dt className="text-subtle-foreground">{t('peek.fileType')}</dt>
              <dd className="font-mono text-muted-foreground">{fileMeta.contentType}</dd>
            </div>
            <div>
              <dt className="text-subtle-foreground">{t('peek.uploadedAt')}</dt>
              <dd className="tabular-nums text-muted-foreground">{f.dateTime(fileMeta.createdAt)}</dd>
            </div>
          </dl>
        ) : fileQueryError ? (
          <ErrorText>{fileQueryError}</ErrorText>
        ) : (
          <p className="font-mono text-xs text-subtle-foreground">{doc.sourceFileId}</p>
        )}
      </section>

      {(xmlLoading || xmlPreview) && (
        <section className="space-y-2" data-testid="document-peek-xml-preview">
          <h3 className="text-xs font-semibold text-muted-foreground">{t('peek.xmlPreviewSection')}</h3>
          {xmlLoading ? (
            <p className="text-xs text-subtle-foreground">{t('peek.xmlLoading')}</p>
          ) : xmlPreview ? (
            <div className="space-y-3 rounded-lg border border-border bg-card p-3 text-xs">
              {(xmlPreview.series || xmlPreview.number) ? (
                <p className="text-subtle-foreground">
                  {t('peek.xmlSeriesNumber')}:{' '}
                  <CodeText className="text-foreground">
                    {[xmlPreview.series, xmlPreview.number].filter(Boolean).join('-')}
                  </CodeText>
                </p>
              ) : null}
              <div className="grid gap-3 sm:grid-cols-2">
                {xmlPreview.seller.name ? (
                  <div>
                    <p className="text-subtle-foreground">{t('peek.xmlSeller')}</p>
                    <p className="font-medium text-foreground">{xmlPreview.seller.name}</p>
                    {xmlPreview.seller.taxCode ? (
                      <p className="text-subtle-foreground">
                        {t('peek.xmlTaxCode')}: <CodeText>{xmlPreview.seller.taxCode}</CodeText>
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {xmlPreview.buyer.name ? (
                  <div>
                    <p className="text-subtle-foreground">{t('peek.xmlBuyer')}</p>
                    <p className="font-medium text-foreground">{xmlPreview.buyer.name}</p>
                    {xmlPreview.buyer.taxCode ? (
                      <p className="text-subtle-foreground">
                        {t('peek.xmlTaxCode')}: <CodeText>{xmlPreview.buyer.taxCode}</CodeText>
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {xmlPreview.lines.length > 0 ? (
                <div className="overflow-x-auto rounded-md border border-border">
                  <Table className="w-full text-xs">
                    <TableHeader className="bg-muted/60">
                      <TableRow className="hover:bg-transparent">
                        <TableHead>{t('peek.xmlItem')}</TableHead>
                        <TableHead>{t('peek.xmlUnit')}</TableHead>
                        <TableHead className="text-right">{t('peek.xmlQty')}</TableHead>
                        <TableHead className="text-right">{t('peek.xmlUnitPrice')}</TableHead>
                        <TableHead className="text-right">{t('peek.xmlVatRate')}</TableHead>
                        <TableHead className="text-right">{t('peek.xmlAmount')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {xmlPreview.lines.map((line, idx) => (
                        <TableRow key={`${line.lineNo}-${idx}`}>
                          <TableCell className="whitespace-normal text-foreground">{line.description}</TableCell>
                          <TableCell className="text-muted-foreground">{line.unit}</TableCell>
                          <TableCell className="text-right tabular-nums text-muted-foreground">{line.quantity}</TableCell>
                          <TableCell className="text-right">
                            {line.unitPrice ? <MoneyText>{f.money(line.unitPrice, xmlPreview.currency)}</MoneyText> : ''}
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-muted-foreground">{line.vatRate}</TableCell>
                          <TableCell className="text-right font-medium text-foreground">
                            {line.amount ? <MoneyText>{f.money(line.amount, xmlPreview.currency)}</MoneyText> : ''}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <p className="text-subtle-foreground">{t('peek.xmlEmptyLines')}</p>
              )}
            </div>
          ) : null}
        </section>
      )}

      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-muted-foreground">{t('peek.provenanceSection')}</h3>
        <ProposalSurface proposed={false} className="p-3" data-testid="document-peek-provenance">
          {proposal?.requestedByAgent ? (
            <CoworkerAttribution
              name={proposal.requestedByAgent.name}
              source={attributionSource || t('peek.provenanceAuto')}
            />
          ) : proposal?.requestedByMcp ? (
            proposal.requestedByMcp.coworker ? (
              <CoworkerAttribution
                coworker={proposal.requestedByMcp.coworker}
                source={attributionSource || t('peek.provenanceAuto')}
              />
            ) : (
              <CoworkerAttribution
                name={proposal.requestedByMcp.client}
                role={proposal.requestedByMcp.host}
                source={attributionSource || t('peek.provenanceAuto')}
              />
            )
          ) : fileMeta ? (
            <CoworkerAttribution
              coworker="finance"
              source={attributionSource || t('peek.provenanceAuto')}
            />
          ) : (
            <p className="text-xs text-subtle-foreground">{t('peek.provenanceManual')}</p>
          )}
        </ProposalSurface>
      </section>

      {journal && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold text-muted-foreground">{t('peek.journalSection')}</h3>
          <div className="rounded-lg border border-border bg-card p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">{journal.description}</span>
              <span className="tabular-nums text-subtle-foreground">{f.date(journal.entryDate)}</span>
            </div>
            {journal.lines.length > 0 && (
              <ul className="mt-2 space-y-1 border-t pt-2">
                {journal.lines.slice(0, 4).map((line) => (
                  <li key={line.lineNo} className="flex items-center justify-between gap-2 tabular-nums">
                    <span className="truncate text-muted-foreground">
                      <CodeText>{line.accountCode}</CodeText> {line.accountName}
                    </span>
                    <MoneyText className="shrink-0 text-foreground">
                      {!isZeroAmount(line.debit) ? f.money(line.debit) : f.money(line.credit)}
                    </MoneyText>
                  </li>
                ))}
                {journal.lines.length > 4 && (
                  <li className="text-subtle-foreground tabular-nums">+{journal.lines.length - 4}</li>
                )}
              </ul>
            )}
          </div>
        </section>
      )}

      {exportsList.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold text-muted-foreground">{t('peek.exportsSection')}</h3>
          <ul className="space-y-1 text-xs text-muted-foreground">
            {exportsList.slice(0, 5).map((exp) => (
              <li key={exp.id} className="flex items-center justify-between gap-2 rounded border border-border px-2.5 py-1.5">
                <span className="font-mono text-foreground">{exp.format}</span>
                <span className="tabular-nums text-subtle-foreground">{f.dateTime(exp.at)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {notes && (
        <RecordNotesPanel
          slug={slug}
          target={{ targetType: 'finance.purchase_document', targetId: doc.id }}
          headingId={`peek-notes-${doc.id}`}
          label={tn('panel.toggleOf', { name })}
          empty={tn('panel.emptyRecord')}
        />
      )}
    </div>
  );
}

// A document's row and, when opened, its notes below it (#1672): the notes linked to this document and "Thêm ghi chú".
function DocumentRow({
  d,
  slug,
  notes,
  selected,
  onInspect,
  onRowClick,
}: {
  d: PurchaseDocument;
  slug: string;
  notes: boolean;
  selected: boolean;
  onInspect: (id: string, trigger: HTMLElement) => void;
  onRowClick: (id: string, event: MouseEvent<HTMLTableRowElement>) => void;
}) {
  const t = useTranslations('documents');
  const tn = useTranslations('notes');
  const f = useFormat();
  const [notesOpen, setNotesOpen] = useState(false);
  const name = documentNumber(d);
  return (
    <>
      <TableRow
        data-testid="document-row"
        data-peek-row={d.id}
        data-selected={selected ? 'true' : undefined}
        onClick={(event) => onRowClick(d.id, event)}
        className={cn(
          'cursor-pointer',
          d.voided && 'opacity-60',
          selected && 'bg-primary/5 shadow-[inset_2px_0_0_var(--primary)]',
        )}
      >
        <TableCell data-label={t('columns.issueDate')} className="text-muted-foreground tabular-nums">{f.date(d.issueDate)}</TableCell>
        <TableCell data-label={t('columns.number')} className="font-mono text-xs text-foreground">{name}</TableCell>
        <TableCell data-label={t('columns.direction')}>
          <Badge variant={d.direction === 'sale' ? 'secondary' : 'outline'}>{t(d.direction === 'sale' ? 'direction.sale' : 'direction.purchase')}</Badge>
        </TableCell>
        <TableCell data-label={t('columns.party')} className="text-foreground">{d.partyName}</TableCell>
        <TableCell data-label={t('columns.subtotal')} className="text-right text-muted-foreground tabular-nums">{f.money(d.subtotal)}</TableCell>
        <TableCell data-label={t('columns.vat')} className="text-right text-muted-foreground tabular-nums">{f.money(d.vatAmount)}</TableCell>
        <TableCell data-label={t('columns.total')} className="text-right font-medium text-foreground tabular-nums">
          {f.money(d.total)}
          {d.foreign && (
            <span className="block text-xs font-normal text-subtle-foreground">
              {t('foreign', { total: f.money(d.foreign.total, d.foreign.currency), rate: f.number(d.foreign.rate) })}
            </span>
          )}
        </TableCell>
        <TableCell data-label={t('columns.status')}>
          {/* Voided by reversing its entry (#165): Ludy no longer counts it; the supplier's invoice is unchanged. */}
          <DocumentStatusBadge d={d} />
          <InvoiceCorrections corrects={d.corrects} correctedBy={d.correctedBy} />
        </TableCell>
        <TableCell className="text-right">
          <div className="flex flex-wrap justify-end gap-1.5 max-sm:justify-start">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-peek-trigger={d.id}
              data-testid="document-peek-btn"
              aria-label={t('peek.inspectOf', { name })}
              onClick={(event) => onInspect(d.id, event.currentTarget)}
            >
              {t('peek.inspect')}
            </Button>
            {notes && (
              <Button variant="ghost" size="sm" onClick={() => setNotesOpen((o) => !o)} aria-expanded={notesOpen} aria-label={tn('panel.toggleOf', { name })}>
                {tn('panel.title')}
              </Button>
            )}
          </div>
        </TableCell>
      </TableRow>
      {notesOpen && (
        <TableRow>
          <TableCell colSpan={9} className="py-3">
            <RecordNotesPanel
              slug={slug}
              target={{ targetType: 'finance.purchase_document', targetId: d.id }}
              headingId={`notes-${d.id}`}
              label={tn('panel.toggleOf', { name })}
              empty={tn('panel.emptyRecord')}
            />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export function DocumentsPage() {
  const t = useTranslations('documents');
  const common = useTranslations('common');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  // The documents of the entity chosen in the shell (#1280), cursor-paginated (#8361, #8504).
  const entity = useChosenEntity();
  const docs = useInfiniteQuery({
    ...orpc.documents.listPage.infiniteOptions({
      input: (before: string | undefined) => ({
        legalEntityId: entity.legalEntityId,
        ...(before ? { before } : {}),
      }),
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (lastPage) => (lastPage.truncated && lastPage.nextCursor ? lastPage.nextCursor : undefined),
    }),
    enabled: entity.ready,
  });
  const loadedDocs = useMemo(() => {
    const pages = docs.data?.pages;
    if (!pages) return [];
    const seen = new Set<string>();
    const out: PurchaseDocument[] = [];
    for (const page of pages) {
      for (const item of page.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          out.push(item);
        }
      }
    }
    return out;
  }, [docs.data?.pages]);
  const lastPage = docs.data?.pages[docs.data.pages.length - 1];
  const isTruncated = Boolean(lastPage?.truncated);
  // A filter over the documents shown, started by ?q= from a link (a document found by the command palette, #673).
  const search: { q?: string } = useSearch({ strict: false });
  const [q, setQ] = useState(search.q ?? '');
  useEffect(() => {
    if (search.q !== undefined) setQ(search.q);
  }, [search.q]);
  const term = useDeferredValue(q.trim());
  const visibleDocs = term ? loadedDocs.filter((d) => matchesDocument(d, term)) : loadedDocs;
  const notes = notesInstalled();
  const tableRef = useRef<HTMLDivElement>(null);
  const peek = useListPeekNav({
    items: visibleDocs,
    getId: (d) => d.id,
    containerRef: tableRef,
    enabled: !docs.isPending && !(docs.error && loadedDocs.length === 0) && visibleDocs.length > 0,
    resetKey: `${slug}:${entity.legalEntityId ?? ''}`,
  });

  const activeDoc = peek.activeItem;
  const filesBatchSupported = Boolean((orpc as { files?: { batch?: { queryOptions?: unknown } } }).files?.batch?.queryOptions);
  const fileQuery = useQuery({
    ...(filesBatchSupported && activeDoc?.sourceFileId
      ? orpc.files.batch.queryOptions({ input: { ids: [activeDoc.sourceFileId] } })
      : { queryKey: ['files', 'batch', 'noop'], queryFn: async () => [] }),
    enabled: Boolean(peek.open && activeDoc?.sourceFileId && filesBatchSupported),
  });
  const fileMeta = fileQuery.data?.[0] ?? null;
  const isXml = isXmlInvoiceFile(fileMeta);
  const xmlPreviewQuery = useQuery({
    queryKey: ['documents', 'xml-preview', slug, activeDoc?.sourceFileId ?? ''],
    queryFn: async () => {
      if (!activeDoc?.sourceFileId) return null;
      const blob = await fetchFile(activeDoc.sourceFileId);
      return parseEInvoiceXmlPreview(await blob.text());
    },
    enabled: Boolean(peek.open && activeDoc?.sourceFileId && isXml),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const inboxGetSupported = Boolean((orpc as { inbox?: { get?: { queryOptions?: unknown } } }).inbox?.get?.queryOptions);
  const proposalQuery = useQuery({
    ...(inboxGetSupported && fileMeta?.proposalId
      ? orpc.inbox.get.queryOptions({ input: { id: fileMeta.proposalId } })
      : { queryKey: ['inbox', 'get', 'noop'], queryFn: async () => null }),
    enabled: Boolean(peek.open && fileMeta?.proposalId && inboxGetSupported),
  });

  const journalGetSupported = Boolean((orpc as { journal?: { get?: { queryOptions?: unknown } } }).journal?.get?.queryOptions);
  const journalQuery = useQuery({
    ...(journalGetSupported && activeDoc?.journalEntryId
      ? orpc.journal.get.queryOptions({ input: { id: activeDoc.journalEntryId } })
      : { queryKey: ['journal', 'get', 'noop'], queryFn: async () => null }),
    enabled: Boolean(peek.open && activeDoc?.journalEntryId && journalGetSupported),
  });

  const exportsSupported = Boolean((orpc as { documents?: { exports?: { queryOptions?: unknown } } }).documents?.exports?.queryOptions);
  const exportsQuery = useQuery({
    ...(exportsSupported && activeDoc
      ? orpc.documents.exports.queryOptions({ input: { documentId: activeDoc.id } })
      : { queryKey: ['documents', 'exports', 'noop'], queryFn: async () => [] }),
    enabled: Boolean(peek.open && activeDoc && exportsSupported && installedModules().includes('finance')),
  });

  const [fileAction, setFileAction] = useState<'open' | 'download' | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const fileActionReqRef = useRef(0);
  useEffect(() => {
    fileActionReqRef.current += 1;
    setFileAction(null);
    setFileError(null);
  }, [activeDoc?.id, slug, entity.legalEntityId]);

  useEffect(() => {
    return () => {
      fileActionReqRef.current += 1;
    };
  }, []);

  const handleFileAction = async (mode: 'open' | 'download') => {
    const sourceFileId = activeDoc?.sourceFileId;
    if (!sourceFileId || fileAction !== null) return;
    const reqId = fileActionReqRef.current + 1;
    fileActionReqRef.current = reqId;
    const filenameSnap = fileMeta?.filename ?? (documentNumber(activeDoc) || sourceFileId);
    setFileAction(mode);
    setFileError(null);
    try {
      const blob = await fetchFile(sourceFileId);
      if (fileActionReqRef.current !== reqId) return;
      const url = URL.createObjectURL(blob);
      if (mode === 'open') {
        const opened = window.open(url, '_blank', 'noopener,noreferrer');
        if (!opened) {
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = filenameSnap;
          document.body.append(anchor);
          anchor.click();
          anchor.remove();
        }
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      } else {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filenameSnap;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (err) {
      if (fileActionReqRef.current === reqId) setFileError(errorMessage(err));
    } finally {
      if (fileActionReqRef.current === reqId) setFileAction(null);
    }
  };

  return (
    <>
      <PageHeader title={t('title')} subtitle={t('subtitle')} info={t('subtitleInfo')} />
      {docs.isPending ? (
        <TableSkeleton columns={6} />
      ) : docs.error && loadedDocs.length === 0 ? (
        <LoadError error={docs.error} refetch={docs.refetch} isFetching={docs.isFetching} />
      ) : loadedDocs.length === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <Card className="overflow-hidden gap-0 py-0">
          <CardHeader className="border-b py-3">
            <CardTitle className="text-sm font-medium">{t('listTitle')}</CardTitle>
          </CardHeader>
          <FilterBar
            variant="embedded"
            search={
              <Input
                className="w-full max-w-sm"
                placeholder={t('search')}
                aria-label={t('search')}
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            }
            hasActiveFilters={q.trim().length > 0}
            onClearAll={() => setQ('')}
            clearLabel={t('clearFilter')}
          />
          {visibleDocs.length === 0 ? (
            <div className="p-4">
              <Empty title={t('noMatch')} compact />
            </div>
          ) : (
            <div ref={tableRef} data-testid="documents-list" className="[&>div]:rounded-none [&>div]:border-0">
              <DataTable
                stacked
                numeric={[4, 5, 6]}
                head={[
                  t('columns.issueDate'),
                  t('columns.number'),
                  t('columns.direction'),
                  t('columns.party'),
                  t('columns.subtotal'),
                  t('columns.vat'),
                  t('columns.total'),
                  t('columns.status'),
                  '',
                ]}
              >
                {visibleDocs.map((d) => (
                  <DocumentRow
                    key={d.id}
                    d={d}
                    slug={slug}
                    notes={notes}
                    selected={peek.selectedId === d.id}
                    onInspect={peek.openPeek}
                    onRowClick={peek.onRowClick}
                  />
                ))}
              </DataTable>
            </div>
          )}
          {docs.error && loadedDocs.length > 0 && (
            <div className="border-t border-border p-3" data-testid="documents-load-more-error">
              <LoadError
                error={docs.error}
                refetch={docs.isFetchNextPageError ? () => docs.fetchNextPage() : docs.refetch}
                isFetching={docs.isFetchNextPageError ? docs.isFetchingNextPage : docs.isFetching}
              />
            </div>
          )}
          {isTruncated && (
            <div
              data-testid="documents-truncated-notice"
              className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/30 px-4 py-3"
            >
              <p role="status" className="text-xs text-muted-foreground">
                {t('truncatedNotice', { count: loadedDocs.length })}
              </p>
              {docs.hasNextPage && (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 px-4"
                  loading={docs.isFetchingNextPage}
                  disabled={docs.isFetchingNextPage}
                  onClick={() => void docs.fetchNextPage()}
                  data-testid="documents-load-more"
                >
                  {docs.isFetchingNextPage ? t('loadingMore') : t('loadMore')}
                </Button>
              )}
            </div>
          )}
        </Card>
      )}

      {activeDoc && (
        <PeekSheet
          open={peek.open}
          onClose={peek.closePeek}
          peekId={peek.peekId}
          size="wide"
          data-testid="document-peek-sheet"
          title={documentNumber(activeDoc)}
          description={`${t(activeDoc.direction === 'sale' ? 'direction.sale' : 'direction.purchase')} · ${activeDoc.partyName} · ${f.date(activeDoc.issueDate)}`}
          badges={<DocumentStatusBadge d={activeDoc} />}
          positionLabel={common('peek.position', { index: String(peek.activeIndex + 1), total: String(peek.total) })}
          canPrevious={peek.canPrevious}
          canNext={peek.canNext}
          onPrevious={() => peek.step(-1)}
          onNext={() => peek.step(1)}
          actions={
            <>
              {activeDoc.sourceFileId ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    loading={fileAction === 'open'}
                    disabled={fileAction !== null}
                    onClick={() => void handleFileAction('open')}
                    data-testid="document-peek-open-file"
                  >
                    {t('peek.openFile')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    loading={fileAction === 'download'}
                    disabled={fileAction !== null}
                    onClick={() => void handleFileAction('download')}
                    data-testid="document-peek-download-file"
                  >
                    {t('peek.downloadFile')}
                  </Button>
                </>
              ) : null}
              <VoucherPrintSheet id={activeDoc.id} label={t('peek.printVoucher', { defaultValue: 'In phiếu kho' })} />
              {fileMeta?.proposalId ? (
                <Link
                  to="/$slug/inbox/$id"
                  params={{ slug, id: fileMeta.proposalId }}
                  className={buttonVariants({ size: 'sm', variant: activeDoc.journalEntryId ? 'outline' : 'default' })}
                  data-testid="document-peek-proposal-link"
                >
                  {t('peek.viewProposal')}
                </Link>
              ) : null}
              {activeDoc.journalEntryId ? (
                <Link
                  to="/$slug/journal"
                  params={{ slug }}
                  hash={`entry-${activeDoc.journalEntryId}`}
                  className={buttonVariants({ size: 'sm', variant: 'default' })}
                  data-testid="document-peek-journal-link"
                >
                  {t('peek.viewJournal')}
                </Link>
              ) : null}
            </>
          }
        >
          <DocumentPeekContent
            doc={activeDoc}
            slug={slug}
            notes={notes}
            fileMeta={fileMeta}
            fileLoading={fileQuery.isLoading}
            fileQueryError={fileQuery.isError ? errorMessage(fileQuery.error) : null}
            xmlPreview={xmlPreviewQuery.data ?? null}
            xmlLoading={xmlPreviewQuery.isLoading}
            proposal={proposalQuery.data ?? null}
            journal={journalQuery.data ?? null}
            exportsList={exportsQuery.data ?? []}
            fileError={fileError}
          />
        </PeekSheet>
      )}
    </>
  );
}
