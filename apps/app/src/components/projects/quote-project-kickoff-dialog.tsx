// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32A Slice 2 (#10309): Reusable CRM Quote -> Delivery Project kickoff dialog and form.
// Lazy-mounted: fires zero queries while closed; uses orpc.projects.createFromCrmQuote with
// zero-setup defaults (prefilled name, read-only quote-currency budget pill, builtin:client-onboarding template,
// milestone line checklist, optional SOP playbook, optional Client Portal disabled on private projects),
// and gracefully recovers from 409 PROJECT_CRM_QUOTE_ALREADY_LINKED.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  PROJECT_NAME_MAX,
  type BuiltinProjectTemplateKey,
  type ProjectVisibility,
  type QuoteLine,
  type QuoteStatus,
} from '@ludy/kernel-contract';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { quoteLabel } from '../quote-send.tsx';
import { ErrorText } from '../ui.tsx';
import { client, clientForOrg, errorMessage, getCurrentOrg, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { formatMoney } from '../../lib/format.ts';
import { browserTimeZone } from '../../lib/my-work.ts';

export interface QuoteKickoffSource {
  id: string;
  dealId?: string;
  dealTitle: string;
  partyName: string;
  number: string | null;
  revision: number;
  status: QuoteStatus;
  currency?: string | null | undefined;
  subtotal?: string | null | undefined;
  total?: string | null | undefined;
  acceptedLineNos?: readonly number[] | null | undefined;
  lines?: readonly QuoteLine[] | undefined;
}

export function defaultQuoteKickoffProjectName(
  quote: Pick<QuoteKickoffSource, 'dealTitle' | 'partyName' | 'number' | 'revision'>,
): string {
  const candidates = [quote.dealTitle, quote.partyName, quoteLabel(quote)];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      const points = Array.from(trimmed);
      return points.length <= PROJECT_NAME_MAX
        ? trimmed
        : points.slice(0, PROJECT_NAME_MAX).join('').trimEnd();
    }
  }
  return '';
}

export function resolveInitialSelectedQuoteLineNos(
  lines: readonly QuoteLine[],
  acceptedLineNos?: readonly number[] | null | undefined,
): number[] {
  const itemLines = lines.filter((line) => line.kind === 'item');
  if (acceptedLineNos && acceptedLineNos.length > 0) {
    const acceptedSet = new Set(acceptedLineNos);
    return itemLines.filter((line) => acceptedSet.has(line.lineNo)).map((line) => line.lineNo);
  }
  return itemLines.filter((line) => line.selected !== false).map((line) => line.lineNo);
}

export function isQuoteAlreadyLinkedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; data?: { code?: unknown } };
  return (
    err.code === 'PROJECT_CRM_QUOTE_ALREADY_LINKED' ||
    err.data?.code === 'PROJECT_CRM_QUOTE_ALREADY_LINKED'
  );
}

export function extractAlreadyLinkedProjectId(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const err = error as {
    data?: { existingProjectId?: unknown; data?: { existingProjectId?: unknown } };
  };
  const direct = err.data?.existingProjectId;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const nested = err.data?.data?.existingProjectId;
  if (typeof nested === 'string' && nested.length > 0) return nested;
  return null;
}

export interface QuoteProjectKickoffFormProps {
  quote: QuoteKickoffSource;
  slug: string;
  salesOrderId?: string | null | undefined;
  allowSentQuote?: boolean | undefined;
  onCancel: () => void;
  onBack?: (() => void) | undefined;
  backLabel?: string | undefined;
  onCreated?: ((projectId: string) => void) | undefined;
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function QuoteProjectKickoffForm({
  quote,
  slug,
  salesOrderId,
  allowSentQuote,
  onCancel,
  onBack,
  backLabel,
  onCreated,
}: QuoteProjectKickoffFormProps) {
  const t = useTranslations('quotes.projectKickoff');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const navigate = useNavigate();
  const idPrefix = useId();

  const [name, setName] = useState(() => defaultQuoteKickoffProjectName(quote));
  const [nameError, setNameError] = useState(false);
  const [templateChoiceOverride, setTemplateChoiceOverride] = useState<string | null>(null);
  const [playbookId, setPlaybookId] = useState('');
  const [visibility, setVisibility] = useState<ProjectVisibility>('org');
  const [createMilestonesFromLines, setCreateMilestonesFromLines] = useState(true);
  const [createBudgetLinesFromQuote, setCreateBudgetLinesFromQuote] = useState(false);
  const [selectedLineNosOverride, setSelectedLineNosOverride] = useState<number[] | null>(null);
  const [enableClientPortal, setEnableClientPortal] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState(() => generateIdempotencyKey());
  const [alreadyLinkedProjectId, setAlreadyLinkedProjectId] = useState<string | null>(null);
  const [alreadyLinkedConflict, setAlreadyLinkedConflict] = useState(false);

  const mountedRef = useRef(true);
  const activeQuoteIdRef = useRef(quote.id);
  activeQuoteIdRef.current = quote.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const needsQuoteDetail = quote.lines === undefined;
  const quoteDetailQuery = useQuery({
    ...orpc.crm.quotes.get.queryOptions({ input: { quoteId: quote.id } }),
    enabled: needsQuoteDetail,
    retry: false,
  });

  const templatesQuery = useQuery({
    ...orpc.projects.listTemplates.queryOptions({ input: { language: locale } }),
    retry: false,
  });

  const playbooksQuery = useQuery({
    ...orpc.projects.sopPlaybooks.list.queryOptions({ input: { includeArchived: false } }),
    retry: false,
  });

  const createFromQuote = useMutation(orpc.projects.createFromCrmQuote.mutationOptions());

  useEffect(() => {
    setName(defaultQuoteKickoffProjectName(quote));
    setNameError(false);
    setTemplateChoiceOverride(null);
    setPlaybookId('');
    setVisibility('org');
    setCreateMilestonesFromLines(true);
    setCreateBudgetLinesFromQuote(false);
    setSelectedLineNosOverride(null);
    setEnableClientPortal(false);
    setIdempotencyKey(generateIdempotencyKey());
    setAlreadyLinkedProjectId(null);
    setAlreadyLinkedConflict(false);
    createFromQuote.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote.id]);

  const resolvedLines = quote.lines ?? quoteDetailQuery.data?.lines ?? [];
  const itemLines = resolvedLines.filter((line) => line.kind === 'item');
  const resolvedAcceptedLineNos = quote.acceptedLineNos ?? quoteDetailQuery.data?.acceptedLineNos;
  const defaultSelectedLineNos = resolveInitialSelectedQuoteLineNos(
    resolvedLines,
    resolvedAcceptedLineNos,
  );
  const selectedLineNos = selectedLineNosOverride ?? defaultSelectedLineNos;
  const selectedLineSet = new Set(selectedLineNos);

  const templates = templatesQuery.data?.templates ?? [];
  const defaultTemplateChoice = templates.some(
    (tpl) => tpl.source === 'builtin' && (tpl.builtinKey ?? tpl.id) === 'client-onboarding',
  )
    ? 'builtin:client-onboarding'
    : '';
  const templateChoice = templateChoiceOverride ?? defaultTemplateChoice;

  const activePlaybooks = (playbooksQuery.data?.playbooks ?? []).filter((pb) => pb.active);

  const rawBudget =
    (typeof quote.subtotal === 'string' && quote.subtotal.trim().length > 0
      ? quote.subtotal
      : typeof quoteDetailQuery.data?.subtotal === 'string' && quoteDetailQuery.data.subtotal.trim().length > 0
        ? quoteDetailQuery.data.subtotal
        : typeof quote.total === 'string' && quote.total.trim().length > 0
          ? quote.total
          : quoteDetailQuery.data?.total) ?? null;
  const explicitQuoteCurrency =
    typeof quote.currency === 'string' && quote.currency.trim().length > 0
      ? quote.currency.trim().toUpperCase()
      : null;
  const detailQuoteCurrency =
    typeof quoteDetailQuery.data?.currency === 'string' && quoteDetailQuery.data.currency.trim().length > 0
      ? quoteDetailQuery.data.currency.trim().toUpperCase()
      : null;
  const quoteCurrency = explicitQuoteCurrency ?? detailQuoteCurrency ?? 'VND';
  const currencyUnresolved =
    explicitQuoteCurrency === null &&
    needsQuoteDetail &&
    detailQuoteCurrency === null &&
    (quoteDetailQuery.isPending || quoteDetailQuery.isError);
  const formattedBudget = rawBudget && !currencyUnresolved ? formatMoney(rawBudget, locale, quoteCurrency) : '';
  const refLabel = quoteLabel(quote);
  const isPrivate = visibility === 'private';

  const toggleLineSelection = (lineNo: number, checked: boolean) => {
    const next = new Set(selectedLineNos);
    if (checked) {
      next.add(lineNo);
    } else {
      next.delete(lineNo);
    }
    setSelectedLineNosOverride(
      itemLines.map((line) => line.lineNo).filter((n) => next.has(n)),
    );
  };

  const handleVisibilityChange = (nextVisibility: ProjectVisibility) => {
    setVisibility(nextVisibility);
    if (nextVisibility === 'private') {
      setEnableClientPortal(false);
    }
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setNameError(true);
      return;
    }
    setNameError(false);

    const templateRef = !templateChoice
      ? {}
      : templateChoice.startsWith('builtin:')
        ? {
            builtinKey: templateChoice.slice(
              templateChoice.indexOf(':') + 1,
            ) as BuiltinProjectTemplateKey,
          }
        : { templateId: templateChoice.slice(templateChoice.indexOf(':') + 1) };

    const linesLoaded = !needsQuoteDetail || quoteDetailQuery.data !== undefined;
    const shouldCreateMilestones =
      createMilestonesFromLines && (!linesLoaded || selectedLineNos.length > 0);
    const shouldCreateBudgetLines =
      createBudgetLinesFromQuote && (!linesLoaded || selectedLineNos.length > 0);

    const originEpoch = getCacheEpoch(queryClient);
    const originOrg = getCurrentOrg();
    const submitQuoteId = quote.id;
    const submitSlug = slug;
    const isStillCurrent = () =>
      mountedRef.current &&
      activeQuoteIdRef.current === submitQuoteId &&
      getCacheEpoch(queryClient) === originEpoch &&
      getCurrentOrg() === originOrg;

    try {
      const res = await createFromQuote.mutateAsync({
        quoteId: submitQuoteId,
        ...(salesOrderId ? { salesOrderId } : {}),
        name: trimmedName,
        visibility,
        ...templateRef,
        ...(playbookId ? { playbookId } : {}),
        createMilestonesFromLines: shouldCreateMilestones,
        ...(shouldCreateBudgetLines ? { createBudgetLinesFromQuote: true } : {}),
        ...((shouldCreateMilestones || shouldCreateBudgetLines) && linesLoaded && itemLines.length > 0
          ? { selectedLineNos }
          : {}),
        enableClientPortal: isPrivate ? false : enableClientPortal,
        timeZone: browserTimeZone(),
        language: locale,
        ...(allowSentQuote ? { allowSentQuote: true } : {}),
        idempotencyKey,
      });

      if (!isStillCurrent()) return;

      void queryClient.invalidateQueries({ queryKey: orpc.projects.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.byCrmSource.key() });
      onCreated?.(res.projectId);
      if (submitSlug && res.projectId) {
        void navigate({
          to: '/$slug/projects/$id',
          params: { slug: submitSlug, id: res.projectId },
        });
      }
    } catch (error) {
      if (!isStillCurrent()) return;

      if (isQuoteAlreadyLinkedError(error)) {
        setAlreadyLinkedConflict(true);
        void queryClient.invalidateQueries({ queryKey: orpc.projects.byCrmSource.key() });
        const extracted = extractAlreadyLinkedProjectId(error);
        if (extracted) {
          setAlreadyLinkedProjectId(extracted);
        } else {
          const scopedClient = submitSlug ? clientForOrg(submitSlug) : client;
          void scopedClient.projects
            .byCrmSource({ quoteIds: [submitQuoteId] })
            .then((lookup) => {
              if (!isStillCurrent()) return;
              const found =
                lookup.projects.find((p) => p.crmQuoteId === submitQuoteId) ?? lookup.projects[0];
              if (found?.id) {
                setAlreadyLinkedProjectId(found.id);
              }
            })
            .catch(() => undefined);
        }
      }
    }
  };

  if (alreadyLinkedConflict) {
    return (
      <div className="space-y-4" data-testid="quote-kickoff-already-linked">
        <div
          role="status"
          className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm"
        >
          <p className="font-medium text-foreground">{t('alreadyLinkedTitle')}</p>
          <p className="text-xs text-muted-foreground">{t('alreadyLinkedDesc')}</p>
        </div>
        <DialogFooter className="gap-2 sm:gap-2">
          <Button type="button" variant="outline" className="min-h-11" onClick={onCancel}>
            {t('cancelBtn')}
          </Button>
          {alreadyLinkedProjectId && slug && (
            <Link
              to="/$slug/projects/$id"
              params={{ slug, id: alreadyLinkedProjectId }}
              onClick={onCancel}
              className="inline-flex min-h-11 items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              data-testid="quote-kickoff-open-existing-project"
            >
              {t('openProject')}
            </Link>
          )}
        </DialogFooter>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4" data-testid="quote-kickoff-form">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs">
        <div className="min-w-0 space-y-0.5">
          <div>
            <span className="text-subtle-foreground">{t('clientLabel')}: </span>
            <span className="font-medium text-foreground" data-testid="quote-kickoff-client-name">
              {quote.partyName}
            </span>
          </div>
          {refLabel && (
            <div>
              <span className="text-subtle-foreground">{t('quoteLabel')}: </span>
              <span className="font-medium text-foreground tabular-nums">{refLabel}</span>
            </div>
          )}
        </div>
        <div className="flex flex-col items-end gap-0.5">
          <span className="text-xs text-subtle-foreground">{t('budgetLabel')}</span>
          <Badge
            variant="secondary"
            className="tabular-nums font-medium"
            data-testid="quote-kickoff-budget-pill"
          >
            {formattedBudget || t('budgetEmpty')}
          </Badge>
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-name`} className="text-xs">
          {t('projectNameLabel')}
        </Label>
        <Input
          id={`${idPrefix}-name`}
          value={name}
          maxLength={PROJECT_NAME_MAX}
          placeholder={t('projectNamePlaceholder')}
          onChange={(e) => {
            setName(e.target.value);
            if (nameError) setNameError(false);
          }}
          aria-invalid={nameError}
          className="min-h-11"
          data-testid="quote-kickoff-project-name"
        />
        {nameError && <ErrorText>{t('projectNameRequired')}</ErrorText>}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-template`} className="text-xs">
            {t('templateLabel')}
          </Label>
          <NativeSelect
            id={`${idPrefix}-template`}
            value={templateChoice}
            onChange={(e) => setTemplateChoiceOverride(e.target.value)}
            className="w-full [&>select]:min-h-11"
            data-testid="quote-kickoff-template-select"
          >
            <NativeSelectOption value="">{t('blankTemplateOption')}</NativeSelectOption>
            {templates.map((tpl) => {
              const value =
                tpl.source === 'builtin'
                  ? `builtin:${tpl.builtinKey ?? tpl.id}`
                  : `custom:${tpl.id}`;
              return (
                <NativeSelectOption key={tpl.id} value={value}>
                  {t('templateOption', { name: tpl.name, count: String(tpl.taskCount) })}
                </NativeSelectOption>
              );
            })}
          </NativeSelect>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-visibility`} className="text-xs">
            {t('visibilityLabel')}
          </Label>
          <NativeSelect
            id={`${idPrefix}-visibility`}
            value={visibility}
            onChange={(e) => handleVisibilityChange(e.target.value as ProjectVisibility)}
            className="w-full [&>select]:min-h-11"
            data-testid="quote-kickoff-visibility-select"
          >
            <NativeSelectOption value="org">{t('visibilityOrg')}</NativeSelectOption>
            <NativeSelectOption value="private">{t('visibilityPrivate')}</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>

      <div className="space-y-2 rounded-lg border border-border p-3">
        <label className="inline-flex min-h-11 md:min-h-8 cursor-pointer items-center gap-2 text-sm font-medium text-foreground">
          <Checkbox
            checked={createMilestonesFromLines}
            onCheckedChange={(checked) => setCreateMilestonesFromLines(Boolean(checked))}
            data-testid="quote-kickoff-milestones-toggle"
          />
          <span>{t('milestonesToggle')}</span>
        </label>

        <label className="flex min-h-11 md:min-h-8 cursor-pointer items-center gap-2 text-sm font-medium text-foreground">
          <Checkbox
            checked={createBudgetLinesFromQuote}
            onCheckedChange={(checked) => setCreateBudgetLinesFromQuote(Boolean(checked))}
            data-testid="quote-kickoff-budget-lines-toggle"
          />
          <span>{t('budgetLinesToggle')}</span>
        </label>
        <p className="pl-6 text-xs text-muted-foreground">{t('budgetLinesHint')}</p>

        {(createMilestonesFromLines || createBudgetLinesFromQuote) && (
          <div className="space-y-1.5 pl-6">
            {needsQuoteDetail && quoteDetailQuery.isPending ? (
              <p className="text-xs text-muted-foreground">{t('milestonesLoading')}</p>
            ) : itemLines.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('milestonesEmpty')}</p>
            ) : (
              <>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {t('milestonesSelectedCount', {
                    count: String(selectedLineNos.length),
                    total: String(itemLines.length),
                  })}
                </p>
                <ul
                  className="max-h-40 space-y-1 overflow-y-auto pr-1"
                  data-testid="quote-kickoff-lines-checklist"
                >
                  {itemLines.map((line) => (
                    <li
                      key={line.lineNo}
                      className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-muted/40"
                    >
                      <label className="inline-flex min-h-11 md:min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2">
                        <Checkbox
                          checked={selectedLineSet.has(line.lineNo)}
                          onCheckedChange={(checked) =>
                            toggleLineSelection(line.lineNo, Boolean(checked))
                          }
                          data-testid={`quote-kickoff-line-${line.lineNo}`}
                        />
                        <span className="truncate text-foreground">{line.description}</span>
                      </label>
                      <span className="shrink-0 text-muted-foreground tabular-nums">
                        {formatMoney(line.amount, locale, quoteCurrency)}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-playbook`} className="text-xs">
          {t('playbookLabel')}
        </Label>
        <NativeSelect
          id={`${idPrefix}-playbook`}
          value={playbookId}
          onChange={(e) => setPlaybookId(e.target.value)}
          className="w-full [&>select]:min-h-11"
          data-testid="quote-kickoff-playbook-select"
        >
          <NativeSelectOption value="">{t('playbookNone')}</NativeSelectOption>
          {activePlaybooks.map((pb) => (
            <NativeSelectOption key={pb.id} value={pb.id}>
              {t('playbookOption', { name: pb.name, count: String(pb.steps.length) })}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      <div className="space-y-1 rounded-lg border border-border p-3">
        <label
          className={`inline-flex min-h-11 md:min-h-8 items-center gap-2 text-sm font-medium ${
            isPrivate ? 'cursor-not-allowed text-muted-foreground' : 'cursor-pointer text-foreground'
          }`}
        >
          <Checkbox
            checked={!isPrivate && enableClientPortal}
            disabled={isPrivate}
            onCheckedChange={(checked) => setEnableClientPortal(Boolean(checked))}
            data-testid="quote-kickoff-portal-toggle"
          />
          <span>{t('portalToggle')}</span>
        </label>
        <p className="pl-6 text-xs text-muted-foreground" data-testid="quote-kickoff-portal-hint">
          {isPrivate ? t('portalDisabledPrivate') : t('portalHint')}
        </p>
      </div>

      {createFromQuote.error && !alreadyLinkedConflict && (
        <ErrorText>{errorMessage(createFromQuote.error)}</ErrorText>
      )}

      <DialogFooter className="gap-2 sm:gap-2">
        {onBack && backLabel && (
          <Button
            type="button"
            variant="ghost"
            className="min-h-11 sm:mr-auto"
            disabled={createFromQuote.isPending}
            onClick={onBack}
            data-testid="quote-kickoff-back-btn"
          >
            {backLabel}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={createFromQuote.isPending}
          onClick={onCancel}
          data-testid="quote-kickoff-cancel-btn"
        >
          {t('cancelBtn')}
        </Button>
        <Button
          type="submit"
          className="min-h-11"
          disabled={createFromQuote.isPending || (needsQuoteDetail && quoteDetailQuery.isPending)}
          loading={createFromQuote.isPending}
          data-testid="quote-kickoff-submit-btn"
        >
          {createFromQuote.isPending ? t('creatingBtn') : t('submitBtn')}
        </Button>
      </DialogFooter>
    </form>
  );
}

export interface QuoteProjectKickoffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  quote: QuoteKickoffSource;
  slug: string;
  salesOrderId?: string | null | undefined;
  allowSentQuote?: boolean | undefined;
  onCreated?: ((projectId: string) => void) | undefined;
}

export function QuoteProjectKickoffDialog({
  open,
  onOpenChange,
  quote,
  slug,
  salesOrderId,
  allowSentQuote,
  onCreated,
}: QuoteProjectKickoffDialogProps) {
  const t = useTranslations('quotes.projectKickoff');
  const common = useTranslations('common');

  // Strictly zero queries while closed.
  if (!open) return null;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="sm:max-w-lg"
        data-testid="quote-project-kickoff-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDesc')}</DialogDescription>
        </DialogHeader>
        <QuoteProjectKickoffForm
          quote={quote}
          slug={slug}
          salesOrderId={salesOrderId}
          allowSentQuote={allowSentQuote}
          onCancel={() => onOpenChange(false)}
          onCreated={(projectId) => {
            onOpenChange(false);
            onCreated?.(projectId);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
