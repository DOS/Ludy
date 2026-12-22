// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32A Slice 2 (#10309): Zero-setup "Từ báo giá CRM" kickoff picker dialog inside Projects.
// Lazy-mounted: fires zero crm.* queries while closed; loads accepted CRM quotes + linked projects
// on open, filters client-side, links directly to already-created projects, and kicks off unlinked
// quotes via the shared QuoteProjectKickoffForm.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  PROJECT_CRM_SOURCE_LOOKUP_MAX,
  type ProjectByCrmSourceItem,
  type QuoteSummary,
} from '@ludy/kernel-contract';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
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
import { quoteLabel } from '../quote-send.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { formatMoney } from '../../lib/format.ts';
import { QuoteProjectKickoffForm } from './quote-project-kickoff-dialog.tsx';

function normalizeSearchText(value: string): string {
  return value
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function filterAcceptedCrmQuotes(
  quotes: readonly QuoteSummary[],
  search: string,
): QuoteSummary[] {
  const needle = normalizeSearchText(search);
  if (!needle) return [...quotes];
  return quotes.filter((q) => {
    const label = quoteLabel(q);
    return (
      normalizeSearchText(label).includes(needle) ||
      normalizeSearchText(q.dealTitle).includes(needle) ||
      normalizeSearchText(q.partyName).includes(needle)
    );
  });
}

export interface ProjectCrmKickoffPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  onCreated?: ((projectId: string) => void) | undefined;
}

function ProjectCrmKickoffPickerBody({
  slug,
  onClose,
  onCreated,
}: {
  slug: string;
  onClose: () => void;
  onCreated?: ((projectId: string) => void) | undefined;
}) {
  const t = useTranslations('projects.crmKickoff');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [search, setSearch] = useState('');
  const [selectedQuote, setSelectedQuote] = useState<QuoteSummary | null>(null);

  const quotesQuery = useQuery({
    ...orpc.crm.quotes.list.queryOptions({ input: { status: 'accepted', limit: 50 } }),
    retry: false,
  });

  const acceptedQuotes = quotesQuery.data?.items ?? [];
  const quoteIds = acceptedQuotes
    .slice(0, PROJECT_CRM_SOURCE_LOOKUP_MAX)
    .map((q) => q.id);

  const linkedProjectsQuery = useQuery({
    ...orpc.projects.byCrmSource.queryOptions({ input: { quoteIds } }),
    enabled: quoteIds.length > 0,
    retry: false,
  });

  const linkedProjectByQuote = new Map<string, ProjectByCrmSourceItem>();
  for (const project of linkedProjectsQuery.data?.projects ?? []) {
    if (project.crmQuoteId && !linkedProjectByQuote.has(project.crmQuoteId)) {
      linkedProjectByQuote.set(project.crmQuoteId, project);
    }
  }

  const filteredQuotes = filterAcceptedCrmQuotes(acceptedQuotes, search);

  if (selectedQuote !== null) {
    return (
      <QuoteProjectKickoffForm
        quote={selectedQuote}
        slug={slug}
        onCancel={onClose}
        onBack={() => setSelectedQuote(null)}
        backLabel={t('backToList')}
        onCreated={(projectId) => {
          onClose();
          onCreated?.(projectId);
        }}
      />
    );
  }

  return (
    <div className="space-y-4" data-testid="project-crm-kickoff-picker-body">
      <div className="space-y-1.5">
        <Label htmlFor="crm-kickoff-picker-search" className="text-xs">
          {t('searchLabel')}
        </Label>
        <Input
          id="crm-kickoff-picker-search"
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('searchPlaceholder')}
          className="min-h-11"
          data-testid="crm-kickoff-picker-search"
        />
      </div>

      {quotesQuery.error && <ErrorText>{errorMessage(quotesQuery.error)}</ErrorText>}

      {quotesQuery.isPending || (quoteIds.length > 0 && linkedProjectsQuery.isPending) ? (
        <p className="py-6 text-center text-sm text-muted-foreground" role="status">
          {t('loadingQuotes')}
        </p>
      ) : acceptedQuotes.length === 0 ? (
        <p
          className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground"
          data-testid="crm-kickoff-picker-empty"
        >
          {t('emptyQuotes')}
        </p>
      ) : filteredQuotes.length === 0 ? (
        <p
          className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground"
          data-testid="crm-kickoff-picker-empty-search"
        >
          {t('emptySearch')}
        </p>
      ) : (
        <ul
          className="max-h-80 space-y-2 overflow-y-auto pr-1"
          data-testid="crm-kickoff-picker-list"
        >
          {filteredQuotes.map((quote) => {
            const linked = linkedProjectByQuote.get(quote.id) ?? null;
            const label = quote.number ? quoteLabel(quote) : t('quoteDraftLabel');
            return (
              <li
                key={quote.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm"
                data-testid={`crm-kickoff-quote-item-${quote.id}`}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground tabular-nums">{label}</span>
                    {linked && (
                      <Badge variant="secondary" data-testid="crm-kickoff-already-linked-badge">
                        {t('alreadyLinkedBadge')}
                      </Badge>
                    )}
                  </div>
                  <p className="truncate text-sm text-foreground">{quote.dealTitle}</p>
                  <p className="truncate text-xs text-muted-foreground tabular-nums">
                    {t('quoteMeta', {
                      party: quote.partyName,
                      total: formatMoney(quote.total, locale, quote.currency?.trim().toUpperCase() || 'VND'),
                    })}
                  </p>
                </div>
                <div className="shrink-0">
                  {linked ? (
                    <Link
                      to="/$slug/projects/$id"
                      params={{ slug, id: linked.id }}
                      onClick={onClose}
                      className="inline-flex min-h-11 md:min-h-8 items-center justify-center rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                      data-testid="crm-kickoff-open-project"
                    >
                      {t('openProject')}
                    </Link>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      className="min-h-11 md:min-h-8"
                      onClick={() => setSelectedQuote(quote)}
                      data-testid="crm-kickoff-select-quote"
                    >
                      {t('selectToKickoff')}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
          {common('close')}
        </Button>
      </DialogFooter>
    </div>
  );
}

export function ProjectCrmKickoffPickerDialog({
  open,
  onOpenChange,
  slug,
  onCreated,
}: ProjectCrmKickoffPickerDialogProps) {
  const t = useTranslations('projects.crmKickoff');
  const common = useTranslations('common');

  // Strictly zero crm.* queries while closed.
  if (!open) return null;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="sm:max-w-xl"
        data-testid="project-crm-kickoff-picker-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('pickerTitle')}</DialogTitle>
          <DialogDescription>{t('pickerDesc')}</DialogDescription>
        </DialogHeader>
        <ProjectCrmKickoffPickerBody
          slug={slug}
          onClose={() => onOpenChange(false)}
          onCreated={onCreated}
        />
      </DialogContent>
    </Dialog>
  );
}
