import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PORTAL_PASSWORD_MAX,
  type PortalDocCategory,
  type PortalListDirection,
  type PortalThreeWayBriefSeverity,
  type ReconcileOutcome,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, LoadError, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { PortalSyncPanel } from '../components/portal-sync.tsx';
import { EinvoicePullPreviewPanel } from '../components/finance/einvoice-pull-preview-panel.tsx';
import { getConfig } from '../lib/auth.ts';
import { keepEntity } from '../lib/legal-entity-choice.ts';
import { canSyncFromPortal } from '../lib/portal-sync.ts';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient, uploadFiles } from '../lib/api.ts';
import { saveBase64File } from '../lib/save-file.ts';
import {
  PORTAL_CATEGORY_FILTER_KEYS,
  PORTAL_FILTER_KEYS,
  SECTIONS,
  canImportPortalList,
  categoryFilterInputOf,
  categoryPillCount,
  filterInputOf,
  filterPillCount,
  formatPeriod,
  invoiceLabel,
  isZeroMoney,
  itemsByOutcome,
  mailFailed,
  outcomeTotal,
  pickProblem,
  pollWhilePending,
  pollWhileSending,
  portalSearch,
  type PortalCategoryFilterKey,
  type PortalFilterKey,
  type PortalSearch,
  type ReconcileItem,
} from '../lib/portal-list.ts';
import { defaultPeriod, periodChoiceOf, periodKey, switchKind, yearOptions, type PeriodChoice, type PeriodKind } from '../lib/vat.ts';

const SKIPPED_SHOWN = 20;

const DOC_CATEGORY_BADGE_VARIANT: Readonly<Record<PortalDocCategory, 'outline' | 'brand' | 'secondary'>> = {
  A: 'outline',
  B: 'brand',
  C: 'secondary',
  D: 'outline',
};

const THREE_WAY_SEVERITY_VARIANT: Readonly<Record<PortalThreeWayBriefSeverity, 'success' | 'outline' | 'warning' | 'destructive'>> = {
  clean: 'success',
  info: 'outline',
  warning: 'warning',
  critical: 'destructive',
};

// Opt-in encrypted GDT portal password card (Wave 36-2, #13684): owner/admin only, strictly org + legal entity scoped.
// Never displays plaintext password; human always solves every CAPTCHA on every portal sync session.
function PortalCredentialVaultCard({ legalEntityId, canSave }: { legalEntityId: string | undefined; canSave: boolean }) {
  const t = useTranslations('portalList.vault');
  const f = useFormat();
  const [editing, setEditing] = useState(false);
  const [password, setPassword] = useState('');
  const [consent, setConsent] = useState(false);
  const statusInput = legalEntityId ? { legalEntityId } : {};
  const status = useQuery(orpc.portalSync.credentialStatus.queryOptions({ input: statusInput }));
  const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.portalSync.credentialStatus.key() });

  const save = useMutation({
    mutationFn: async () => {
      const secret = password;
      setPassword('');
      return client.portalSync.saveCredential({ ...statusInput, password: secret, consent: true });
    },
    onSuccess: () => {
      setEditing(false);
      setConsent(false);
      refresh();
    },
    gcTime: 0,
  });

  const clear = useMutation({
    mutationFn: () => client.portalSync.clearCredential(statusInput),
    onSuccess: () => {
      setEditing(false);
      setPassword('');
      setConsent(false);
      refresh();
    },
  });

  useEffect(() => {
    setPassword('');
    setConsent(false);
    setEditing(false);
  }, [legalEntityId]);

  const data = status.data;
  if (!canSave && !data?.configured && !data?.ownerLeft && !status.error && !clear.error) return null;

  return (
    <Card className="block p-4" role="region" aria-label={t('title')} data-testid="portal-credential-vault">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
            {data && (
              <Badge variant={data.configured ? 'success' : data.ownerLeft ? 'warning' : 'outline'} data-testid="portal-credential-status-badge">
                {data.configured ? t('statusSaved') : data.ownerLeft ? t('statusOwnerLeft') : t('statusNotSaved')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('description')}</p>
          <p className="text-xs font-medium text-foreground">{t('captchaNotice')}</p>
          {data?.updatedAt && (
            <p className="text-xs text-subtle-foreground">{t('updatedAt', { time: f.dateTime(data.updatedAt) })}</p>
          )}
        </div>
        {!editing && (
          <div className="flex flex-wrap gap-2">
            {canSave && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                onClick={() => {
                  save.reset();
                  clear.reset();
                  setEditing(true);
                }}
                data-testid="portal-credential-edit"
              >
                {data?.configured ? t('replace') : t('enable')}
              </Button>
            )}
            {(data?.configured || data?.ownerLeft) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 text-destructive hover:text-destructive"
                loading={clear.isPending}
                disabled={clear.isPending}
                onClick={() => clear.mutate()}
                data-testid="portal-credential-clear"
              >
                {t('clear')}
              </Button>
            )}
          </div>
        )}
      </div>

      {(status.error || (!editing && clear.error)) && (
        <div className="mt-2">
          <ErrorText>{errorMessage(status.error ?? clear.error)}</ErrorText>
        </div>
      )}

      {editing && (
        <form
          className="mt-3 space-y-3 border-t border-border pt-3"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            if (!password || !consent) return;
            save.mutate();
          }}
        >
          <div className="max-w-sm space-y-1">
            <Label htmlFor="portal-vault-password" className="text-xs">
              {t('passwordLabel')}
            </Label>
            <Input
              id="portal-vault-password"
              name="portal-vault-secret"
              type="password"
              className="min-h-11"
              autoComplete="new-password"
              data-1p-ignore
              data-lpignore="true"
              maxLength={PORTAL_PASSWORD_MAX}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
            <Checkbox
              checked={consent}
              onCheckedChange={(on) => setConsent(on === true)}
            />
            <span>{t('consent')}</span>
          </label>
          {(save.error || clear.error) && <ErrorText>{errorMessage(save.error ?? clear.error)}</ErrorText>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" className="min-h-11" loading={save.isPending} disabled={!password || !consent || save.isPending} data-testid="portal-credential-save">
              {t('save')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11"
              disabled={save.isPending}
              onClick={() => {
                setPassword('');
                setConsent(false);
                setEditing(false);
                save.reset();
              }}
            >
              {t('cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

// Ly's metered, strictly zero-PII 3-way reconciliation brief card (Wave 36-2, #13684).
// Deterministic bucket counts & severity table work 100% with AI off; NO "Ask Ly" button or coworker chat drawer per Vy sole-interface rule.
function PortalThreeWayBriefCard({
  period,
  legalEntityId,
  direction,
  enabled,
}: {
  period: string;
  legalEntityId: string | undefined;
  direction: PortalListDirection;
  enabled: boolean;
}) {
  const t = useTranslations('portalList.threeWayBrief');
  const f = useFormat();
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const brief = useQuery({
    ...orpc.portalList.threeWayBrief.queryOptions({
      input: { period, legalEntityId, direction, lang },
    }),
    enabled,
  });

  if (brief.isLoading) return <CardSkeleton />;
  if (brief.error) return <LoadError error={brief.error} refetch={brief.refetch} isFetching={brief.isFetching} />;
  const data = brief.data;
  if (!data) return null;

  return (
    <ProposalSurface as="section" proposed={data.tainted} aria-label={t('title')} data-testid="portal-three-way-brief">
      <div className="space-y-3">
        <CoworkerAttribution
          coworker="finance"
          title={t('title')}
          titleAs="h3"
          badgeLabel={data.ai === 'used' ? t('badgeAi') : t('badgeDeterministic')}
          badgeVariant={data.ai === 'used' ? 'proposal' : 'outline'}
          showRole={false}
          aside={
            <Badge variant={THREE_WAY_SEVERITY_VARIANT[data.severity]} data-testid="portal-three-way-brief-severity">
              {t(`severity.${data.severity}`)}
            </Badge>
          }
        />
        <p className="text-sm leading-relaxed text-foreground" data-testid="portal-three-way-brief-summary">
          {data.summary}
        </p>
        <DataTable numeric={[1]} head={[t('columns.bucket'), t('columns.count'), t('columns.severity')]}>
          {data.buckets.map((row) => (
            <TableRow key={row.bucket}>
              <TableCell className="text-foreground">{t(`buckets.${row.bucket}`)}</TableCell>
              <TableCell className="text-right font-mono tabular-nums text-foreground">{f.number(row.count)}</TableCell>
              <TableCell>
                <Badge variant={THREE_WAY_SEVERITY_VARIANT[row.severity]}>{t(`severity.${row.severity}`)}</Badge>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
        <p className="text-xs text-subtle-foreground">{t('privacyNote')}</p>
      </div>
    </ProposalSurface>
  );
}

function ItemRow({ item, slug, direction }: { item: ReconcileItem; slug: string; direction: PortalListDirection }) {
  const t = useTranslations('portalList');
  const f = useFormat();
  const invoice = item.portal ?? item.ludy;
  if (!invoice) return null;
  // A sale's other party is its customer; the seller is the company itself (#2141).
  // On a missing sale or before approval, the portal row carries the buyer's name (#2151).
  const partyName = direction === 'sale' ? (item.portal?.buyerName?.trim() || item.ludy?.buyerName?.trim() || '') : item.portal?.sellerName || item.ludy?.sellerName || '';
  const partyTaxCode = direction === 'sale' ? (item.portal?.buyerTaxCode ?? item.ludy?.buyerTaxCode ?? null) : (item.portal?.sellerTaxCode ?? item.ludy?.sellerTaxCode ?? null);
  const notes: string[] = [];
  // A declared_late item is outside the period by definition; its section says so, and the note gives its posting date.
  if (item.outsidePeriod && item.outcome !== 'declared_late') notes.push(t('notes.outsidePeriod'));
  if (item.outcome === 'declared_late' && item.ludy?.postingDate) notes.push(t('notes.postedOn', { date: f.date(item.ludy.postingDate) }));
  if (item.declaredInLaterPeriod && item.ludy?.postingDate) notes.push(t('notes.declaredInLaterPeriod', { date: f.date(item.ludy.postingDate) }));
  // A recorded sale has no seller code (it does not say which branch issued it), so every match is on series and number.
  if (item.withoutTaxCode && direction !== 'sale') notes.push(t('notes.withoutTaxCode'));
  if (item.duplicateInLudy) notes.push(t('notes.duplicateInLudy'));
  if (item.duplicateRows > 0) notes.push(t('notes.duplicateRows', { count: item.duplicateRows }));
  for (const d of item.differences) {
    if (d === 'currency' && item.ludy?.foreignAmountsMissing) {
      notes.push(t('differences.foreignAmountsMissing'));
    } else if (d === 'currency' && item.portal && item.ludy) {
      notes.push(t('differences.currencyMismatch', { portal: item.portal.currency, ludy: item.ludy.currency }));
    } else {
      notes.push(t(`differences.${d}`));
    }
  }
  return (
    <TableRow>
      <TableCell className="text-muted-foreground tabular-nums">{f.date(invoice.issueDate)}</TableCell>
      <TableCell className="font-mono text-xs text-foreground">{invoiceLabel(invoice)}</TableCell>
      <TableCell className="text-foreground">
        {partyName || (!partyTaxCode ? <span className="text-subtle-foreground">-</span> : null)}
        {partyTaxCode && <span className="block font-mono text-xs text-subtle-foreground">{partyTaxCode}</span>}
      </TableCell>
      <TableCell className="text-right text-foreground tabular-nums">
        {item.portal?.total != null ? f.money(item.portal.total, item.portal.currency) : <span className="text-subtle-foreground">{t('noAmount')}</span>}
      </TableCell>
      <TableCell className="text-right text-foreground tabular-nums">
        {item.ludy ? f.money(item.ludy.total, item.ludy.foreignAmountsMissing ? 'VND' : item.ludy.currency) : '-'}
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-1">
          {item.docCategory && (
            <Badge variant={DOC_CATEGORY_BADGE_VARIANT[item.docCategory]} data-testid={`portal-doc-category-${item.docCategory}`}>
              {t(`categories.badge.${item.docCategory}`)}
            </Badge>
          )}
          {item.channel === 'pos_cash_register' && <Badge variant="brand">{t('channels.pos_cash_register')}</Badge>}
          {item.portal?.statusLabel && <Badge variant={item.portal.status === 'cancelled' || item.portal.status === 'replaced' ? 'destructive' : 'outline'}>{item.portal.statusLabel}</Badge>}
          {item.warnings?.map((w) => (
            <Badge key={w} variant="destructive" data-testid={`portal-warning-${w}`}>
              {t(`warnings.${w}`)}
            </Badge>
          ))}
          {notes.map((n) => (
            <Badge key={n} variant="warning">
              {n}
            </Badge>
          ))}
          {item.ludy?.kind === 'proposal' && (
            <Link to="/$slug/inbox/$id" params={{ slug, id: item.ludy.id }} className="inline-flex items-center rounded-sm text-xs text-link underline-offset-4 hover:underline focus-visible:outline-hidden max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
              {t('openProposal')}
            </Link>
          )}
          {item.ludy?.kind === 'document' && (
            <Link to="/$slug/documents" params={{ slug }} className="inline-flex items-center rounded-sm text-xs text-link underline-offset-4 hover:underline focus-visible:outline-hidden max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
              {t('openDocuments')}
            </Link>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}

function Section({ outcome, items, total, folded, slug, direction }: { outcome: ReconcileOutcome; items: ReconcileItem[]; total: number; folded: boolean; slug: string; direction: PortalListDirection }) {
  const t = useTranslations('portalList');
  const sales = direction === 'sale';
  const prefix = sales ? 'sale.sections' : 'sections';
  // The server lists the first items of a long section; the count and the summary still cover all of them.
  const truncated = total > items.length ? <p className="mt-2 text-sm text-muted-foreground">{t('truncatedSection', { shown: items.length, total })}</p> : null;
  const table = (
    <div className="accounting-table-region">
      <DataTable numeric={[3, 4]} head={[t('columns.issueDate'), t('columns.invoice'), sales ? t('sale.columns.buyer') : t('columns.seller'), t('columns.portalTotal'), t('columns.ludyTotal'), t('columns.notes')]}>
        {items.map((item) => (
          <ItemRow key={`${item.portal?.listId ?? 'ludy'}-${item.portal?.rowNo ?? item.ludy?.id}`} item={item} slug={slug} direction={direction} />
        ))}
      </DataTable>
    </div>
  );
  const title = t(`${prefix}.${outcome}.title`, { count: String(total) });
  if (folded) {
    return (
      <DisclosureCard title={title} keepMounted>
        <p className="mb-2 text-sm text-muted-foreground">{t(`${prefix}.${outcome}.hint`)}</p>
        {table}
        {truncated}
      </DisclosureCard>
    );
  }
  return (
    <section>
      <h2 className="text-base font-semibold text-foreground">{title}</h2>
      <p className="mt-1 mb-2 text-sm text-muted-foreground">{t(`${prefix}.${outcome}.hint`)}</p>
      {table}
      {truncated}
    </section>
  );
}

const REMINDER_DAYS = Array.from({ length: 28 }, (_, i) => i + 1);

// Asking the company for the invoices the portal lists and Ludy lacks (issue #669): one email for the period, to the
// company's contact email (Settings), and an optional monthly reminder. Editors send and set the reminder; everyone
// sees what was sent.
function MissingInvoiceRequest({ period, missing, editor, canManage, slug, legalEntityId }: { period: string; missing: number; editor: boolean; canManage: boolean; slug: string; legalEntityId?: string | undefined }) {
  const t = useTranslations('portalList.request');
  const f = useFormat();
  const status = useQuery({ ...orpc.missingInvoices.status.queryOptions(), refetchInterval: (q) => pollWhileSending(q.state.data) });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.missingInvoices.status.key() });
  const send = useMutation(orpc.missingInvoices.request.mutationOptions({ onSettled: refresh }));
  // The invoices missing from the books of the entity chosen in the shell (#1280), or targeted via notification (#2157).
  const entity = useChosenEntity();
  const activeEntityId = legalEntityId ?? entity.legalEntityId;
  const reminder = useMutation(orpc.missingInvoices.setReminder.mutationOptions({ onSettled: refresh }));
  const data = status.data;
  if (status.isLoading) return <CardSkeleton />;
  if (status.error) return <LoadError error={status.error} refetch={status.refetch} isFetching={status.isFetching} />;
  if (!data) return null;
  const contact = data.contactEmail;
  return (
    <Card className="block p-4" role="region" aria-label={t('title')}>
      <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
      {missing === 0 ? (
        <p className="mt-1 text-sm text-muted-foreground">{t('introNone')}</p>
      ) : contact ? (
        <p className="mt-1 text-sm text-muted-foreground">{t('intro', { email: contact, count: missing })}</p>
      ) : (
        <Alert className="mt-2 border-warning/30 bg-warning/10 text-warning">
          <AlertTitle>{t('noContact')}</AlertTitle>
          <AlertDescription>
            {canManage ? (
              <Link to="/$slug/settings" params={{ slug }} className="inline-flex items-center rounded-sm text-link underline-offset-4 hover:underline focus-visible:outline-hidden max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
                {t('noContactManage')}
              </Link>
            ) : (
              t('noContactAsk')
            )}
          </AlertDescription>
        </Alert>
      )}
      {editor && (
        <div className="mt-3 flex flex-wrap items-end gap-3">
          {missing > 0 && contact && (
            <Button
              className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              loading={send.isPending}
              onClick={() => {
                send.reset();
                send.mutate({ period, legalEntityId: activeEntityId });
              }}
              disabled={send.isPending || (!legalEntityId && !entity.ready)}
            >
              {t('send')}
            </Button>
          )}
          <label className="text-xs">
            <span className="text-subtle-foreground">{t('reminder')}</span>
            <NativeSelect
              aria-label={t('reminder')}
              className="mt-1 w-36 max-md:min-h-11 pointer-coarse:[&_select]:min-h-11"
              value={data.reminderDay ?? ''}
              disabled={reminder.isPending}
              onChange={(e) => reminder.mutate({ day: e.target.value ? Number(e.target.value) : null })}
            >
              <NativeSelectOption value="">{t('reminderOff')}</NativeSelectOption>
              {REMINDER_DAYS.map((day) => (
                // Without a contact email the reminder can only be turned off (the kernel refuses a day with CONTACT_EMAIL_REQUIRED).
                <NativeSelectOption key={day} value={day} disabled={!contact}>
                  {t('reminderDay', { day: String(day) })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        </div>
      )}
      {send.data && (
        <p role="status" aria-live="polite" className={`accounting-panel-reveal mt-2 text-sm ${send.data.status === 'suppressed' ? 'text-warning' : 'text-muted-foreground'}`}>
          {send.data.status === 'suppressed' ? t('suppressed') : t('queued')}
        </p>
      )}
      {(send.error || reminder.error) && (
        <div className="accounting-panel-reveal mt-2">
          <ErrorText>{errorMessage(send.error ?? reminder.error)}</ErrorText>
        </div>
      )}
      <p className="mt-2 text-xs text-subtle-foreground">{data.reminderDay !== null ? t('reminderOn', { day: String(data.reminderDay) }) : t('reminderHint')}</p>
      {!contact && editor && <p className="mt-1 text-xs text-subtle-foreground">{t('reminderNeedsContact')}</p>}
      {data.mails.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-medium text-foreground">{t('historyTitle')}</h3>
          <ul className="mt-1 space-y-1 text-sm">
            {data.mails.map((mail) => (
              <li key={mail.id} className="flex flex-wrap items-center gap-2 text-muted-foreground">
                <span>{f.dateTime(mail.createdAt)}</span>
                <span className="text-foreground">{t(`kind.${mail.kind}`)}</span>
                {mail.periods.length > 0 && <span>{mail.periods.map(formatPeriod).join(', ')}</span>}
                {mail.count !== null && <span>{t('invoices', { count: mail.count })}</span>}
                <Badge variant={mailFailed(mail.status) ? 'warning' : mail.status === 'sent' || mail.status === 'delivered' ? 'success' : 'outline'}>{t(`status.${mail.status}`)}</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

// Reconciliation with the tax portal's purchase list (issue #465): pick the period, upload the .xlsx exported from
// hoadondientu.gdt.gov.vn, and see which invoices the tax authority has that Ludy lacks, and the other way round.
export function PortalListPage() {
  const t = useTranslations('portalList');
  const tPull = useTranslations('einvoicePull');
  const tv = useTranslations('vat');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const org = useQuery(orpc.org.get.queryOptions());
  // The period lives in the address (#1513), left out for the default month.
  const search: PortalSearch = useSearch({ strict: false });
  // The purchase list ("mua vào") or the sales list ("bán ra", #2141); each is imported and compared on its own. The tab
  // is in the address too, so a notification about a sales list opens it.
  const direction: PortalListDirection = search.direction === 'sale' ? 'sale' : 'purchase';
  const navigate = useNavigate();
  const fallback = defaultPeriod('month');
  const fallbackKey = periodKey(fallback);
  const choice = (search.period ? periodChoiceOf(search.period) : null) ?? fallback;
  const period = periodKey(choice);
  // The portal's list against the books of the entity chosen in the shell (#1280), or targeted by ?legalEntityId=
  // from a notification link (#2157); once settled, keep the shell switcher aligned and drop the transient query param.
  const entity = useChosenEntity();
  const pendingEntity = !entity.ready && search.legalEntityId ? { legalEntityId: search.legalEntityId } : {};
  const setChoice = (next: PeriodChoice) => {
    exportXlsx.reset();
    void navigate({ to: '/$slug/portal-invoices', params: { slug }, search: { ...portalSearch(periodKey(next), fallbackKey, direction), ...pendingEntity } });
  };
  const searchEntityValid = Boolean(search.legalEntityId && entity.entities?.some((e) => e.id === search.legalEntityId));
  const activeEntityId = searchEntityValid ? search.legalEntityId : entity.legalEntityId;
  useEffect(() => {
    if (!entity.ready || !search.legalEntityId) return;
    if (searchEntityValid) keepEntity(slug, search.legalEntityId);
    void navigate({ to: '/$slug/portal-invoices', params: { slug }, search: portalSearch(period, fallbackKey, direction), replace: true });
  }, [entity.ready, search.legalEntityId, searchEntityValid, slug, navigate, period, fallbackKey, direction]);
  const sales = direction === 'sale';
  const sx = sales ? 'sale.' : '';
  const [filterKey, setFilterKey] = useState<PortalFilterKey>('all');
  const [categoryKey, setCategoryKey] = useState<PortalCategoryFilterKey>('all');
  const activeFilter = filterInputOf(filterKey);
  const activeCategoryFilter = categoryFilterInputOf(categoryKey);
  const reconcileInput = {
    period,
    legalEntityId: activeEntityId,
    direction,
    ...(activeFilter.channel ? { channel: activeFilter.channel } : {}),
    ...(activeFilter.checkResultKind ? { checkResultKind: activeFilter.checkResultKind } : {}),
    ...(activeCategoryFilter.docCategory ? { docCategory: activeCategoryFilter.docCategory } : {}),
  };
  const report = useQuery({
    ...orpc.portalList.reconcile.queryOptions({ input: reconcileInput }),
    enabled: entity.ready,
    refetchInterval: (q) => pollWhilePending(q.state.data),
  });
  const data = report.data;
  const editor = canImportPortalList(org.data?.role);
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<'not_xlsx' | 'too_large' | null>(null);
  // The assisted sync from the tax portal (issue #325), when the deployment turned it on.
  const canSync = canSyncFromPortal(org.data?.role, getConfig().taxPortalSync);
  const [syncOpen, setSyncOpen] = useState(false);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.portalList.reconcile.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.portalList.threeWayBrief.key() });
  };
  const exportXlsx = useMutation({
    mutationFn: async () => {
      const res = await client.portalList.exportXlsx(reconcileInput);
      saveBase64File({ filename: res.filename, mimeType: res.mimeType, contentBase64: res.xlsxBase64 });
      return res;
    },
  });
  const importList = useMutation({
    mutationFn: async (file: File) => {
      const uploaded = await uploadFiles([file], 'import');
      const fileId = uploaded.files[0]?.fileId;
      if (!fileId) throw new Error(t('uploadFailed'));
      return client.portalList.import({ period, fileId, legalEntityId: activeEntityId, direction });
    },
    onSettled: refresh,
  });
  const removeList = useMutation(orpc.portalList.remove.mutationOptions({ onSettled: refresh }));

  const choose = (file: File | undefined) => {
    if (input.current) input.current.value = '';
    importList.reset();
    if (!file) return;
    const found = pickProblem(file);
    setProblem(found);
    if (!found) importList.mutate(file);
  };

  const indexes = choice.kind === 'month' ? Array.from({ length: 12 }, (_, i) => i + 1) : [1, 2, 3, 4];
  const grouped = data ? itemsByOutcome(data.items) : new Map();
  const doneLists = data?.lists.filter((l) => l.status === 'done') ?? [];
  const doneListIdsKey = doneLists.map((l) => l.id).sort().join(',');
  useEffect(() => {
    if (!doneListIdsKey) return;
    void queryClient.invalidateQueries({ queryKey: orpc.portalList.threeWayBrief.key() });
  }, [doneListIdsKey]);
  // Rows of the period's lists that name an invoice but could not be read: the comparison misses them.
  const skipped = doneLists.flatMap((l) => l.skipped.map((s) => ({ ...s, filename: l.filename })));
  const skippedTotal = doneLists.reduce((sum, l) => sum + l.skippedCount, 0);
  // Rows left out as not the org's purchases (its own sales, another buyer): expected on a mixed export, but a misread
  // buyer code would hide a purchase, so they are shown next to the skipped rows (#506).
  const droppedLists = doneLists.filter((l) => l.ownSalesCount + l.otherBuyerCount > 0);
  const droppedTotal = droppedLists.reduce((sum, l) => sum + l.ownSalesCount + l.otherBuyerCount, 0);

  return (
    <>
      <PageHeader
        title={t(`${sx}title`)}
        subtitle={t(`${sx}subtitle`)}
        info={t(`${sx}subtitleInfo`)}
        actions={
          editor ? (
            <>
              {canSync && !sales && (
                <Button size="lg" variant="outline" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setSyncOpen(true)} disabled={syncOpen}>
                  {t('sync.open')}
                </Button>
              )}
              <input ref={input} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="hidden" aria-label={t('upload')} onChange={(e) => choose(e.target.files?.[0])} />
              <Button loading={importList.isPending} size="lg" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => input.current?.click()} disabled={importList.isPending || !entity.ready}>
                {t('upload')}
              </Button>
            </>
          ) : undefined
        }
      />
      <Tabs
        className="gap-4"
        value={direction}
        onValueChange={(next) => {
          if (next !== 'purchase' && next !== 'sale') return;
          if (next === direction) return;
          importList.reset();
          exportXlsx.reset();
          setProblem(null);
          setSyncOpen(false);
          setFilterKey('all');
          setCategoryKey('all');
          void navigate({ to: '/$slug/portal-invoices', params: { slug }, search: { ...portalSearch(period, fallbackKey, next), ...pendingEntity } });
        }}
      >
        <TabsList aria-label={t('title')}>
          {(['purchase', 'sale'] as const).map((d) => (
            <TabsTrigger key={d} value={d} className="flex-none px-3 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
              {t(`tabs.${d}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        {(['purchase', 'sale'] as const).map((d) => (
          <TabsContent key={d} value={d}>
            {d !== direction ? null : (
              <>
                <div className="mb-4 flex flex-wrap items-end gap-3">
        <label className="text-xs">
          <span className="text-subtle-foreground">{tv('kind')}</span>
          <NativeSelect aria-label={tv('kind')} className="mt-1 w-auto min-w-36 max-md:min-h-11 pointer-coarse:[&_select]:min-h-11" value={choice.kind} onChange={(e) => setChoice(switchKind(choice, e.target.value as PeriodKind))}>
            <NativeSelectOption value="month">{tv('month')}</NativeSelectOption>
            <NativeSelectOption value="quarter">{tv('quarter')}</NativeSelectOption>
          </NativeSelect>
        </label>
        <label className="text-xs">
          <span className="text-subtle-foreground">{choice.kind === 'month' ? tv('month') : tv('quarter')}</span>
          <NativeSelect
            aria-label={choice.kind === 'month' ? tv('month') : tv('quarter')}
            className="mt-1 w-auto min-w-36 max-md:min-h-11 pointer-coarse:[&_select]:min-h-11"
            value={choice.index}
            onChange={(e) => setChoice({ ...choice, index: Number(e.target.value) })}>
            {indexes.map((n) => (
              <NativeSelectOption key={n} value={n}>
                {choice.kind === 'month' ? tv('monthOption', { n: String(n) }) : tv('quarterOption', { n: String(n) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        <label className="text-xs">
          <span className="text-subtle-foreground">{tv('year')}</span>
          <NativeSelect aria-label={tv('year')} className="mt-1 w-auto min-w-28 max-md:min-h-11 pointer-coarse:[&_select]:min-h-11" value={choice.year} onChange={(e) => setChoice({ ...choice, year: Number(e.target.value) })}>
            {yearOptions().map((y) => (
              <NativeSelectOption key={y} value={y}>
                {y}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        {/* Always on the page, so a screen reader hears the period and the counts of its comparison when they arrive, a changed filter included. */}
        <p className="pb-1.5 text-sm text-muted-foreground" role="status" aria-live="polite" data-testid="portal-live-status">
          {data ? t('range', { from: f.date(data.period.from), to: f.date(data.period.to) }) : null}
          {data && doneLists.length > 0 && <span className="sr-only"> {t(`${sx}summaryLine`, { portal: data.summary.portalInvoices, matched: data.summary.matched, inbox: data.summary.inInbox })}</span>}
        </p>
      </div>

      {canSync && !sales && syncOpen && (
        <div className="mb-6">
          <PortalSyncPanel key={period} period={period} periodLabel={formatPeriod(period)} onChanged={refresh} onClose={() => setSyncOpen(false)} />
        </div>
      )}

      {!sales && (org.data?.role === 'owner' || org.data?.role === 'admin') && entity.ready && (
        <div className="mb-6">
          <PortalCredentialVaultCard legalEntityId={activeEntityId} canSave={canSync} />
        </div>
      )}

      {data && (
        <div className="mb-6">
          <DisclosureCard title={`${tPull('title')} · ${t(`tabs.${direction}`)} (${formatPeriod(period)})`} keepMounted data-testid="portal-einvoice-pull-disclosure">
            <EinvoicePullPreviewPanel
              key={`${direction}:${period}:${activeEntityId ?? ''}`}
              slug={slug}
              legalEntityId={activeEntityId}
              defaultDirection={direction}
              defaultFromDate={data.period.from}
              defaultToDate={data.period.to}
              canManage={org.data?.role === 'owner' || org.data?.role === 'admin'}
            />
          </DisclosureCard>
        </div>
      )}

      {problem && (
        <div className="mb-4">
          <ErrorText>{t(`pickProblems.${problem}`)}</ErrorText>
        </div>
      )}
      {(importList.error || removeList.error) && (
        <div className="mb-4">
          <ErrorText>{errorMessage(importList.error ?? removeList.error)}</ErrorText>
        </div>
      )}

      {report.isPending ? (
        <div aria-busy="true" className="accounting-shimmer space-y-8" data-testid="portal-list-skeleton">
          <CardSkeleton className="min-h-[140px]" />
          <div>
            <Skeleton className="mb-2 h-6 w-48" />
            <TableSkeleton columns={5} rows={3} rowClassName="min-h-11 py-2" />
          </div>
        </div>
      ) : report.error ? (
        <div className="accounting-panel-reveal">
          <ErrorText>{errorMessage(report.error)}</ErrorText>
        </div>
      ) : data ? (
        <div className="accounting-entry-reveal space-y-8">
          <Card className="block p-4">
            <h2 className="text-sm font-medium text-foreground">{t('howTitle')}</h2>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
              <li>{t(`${sx}how.login`)}</li>
              <li>{t(`${sx}how.search`)}</li>
              <li>{t(`${sx}how.export`)}</li>
              <li>{t(`${sx}how.upload`)}</li>
            </ol>
          </Card>

          <section>
            <h2 className="mb-2 text-base font-semibold text-foreground">{t('listsTitle', { count: String(data.lists.length) })}</h2>
            {data.lists.length === 0 ? (
              <Empty title={t('noLists')} hint={t(`${sx}noListsHint`)} />
            ) : (
              <div className="accounting-table-region">
                <DataTable head={[t('columns.file'), t('columns.importedAt'), t('columns.listRange'), t('columns.status'), '']}>
                  {data.lists.map((list) => (
                    <TableRow key={list.id}>
                      <TableCell className="text-foreground">{list.filename}</TableCell>
                      <TableCell className="text-muted-foreground tabular-nums">{f.dateTime(list.createdAt)}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {list.listFrom && list.listTo ? t('listRange', { from: f.date(list.listFrom), to: f.date(list.listTo) }) : '-'}
                      </TableCell>
                      <TableCell>
                        {list.status === 'pending' ? (
                          <Badge variant="brand" className="accounting-status-badge">{t('listStatus.pending')}</Badge>
                        ) : list.status === 'done' ? (
                          <div className="flex flex-wrap gap-1">
                            <Badge variant="success" className="accounting-status-badge">{t('listStatus.done', { count: list.rowCount ?? 0 })}</Badge>
                            {list.skippedCount > 0 && <Badge variant="warning">{t('listStatus.skipped', { count: list.skippedCount })}</Badge>}
                            {list.ownSalesCount > 0 && <Badge variant="outline">{t(`${sx}listStatus.ownSales`, { count: list.ownSalesCount })}</Badge>}
                            {list.otherBuyerCount > 0 && <Badge variant="outline">{t(`${sx}listStatus.otherBuyers`, { count: list.otherBuyerCount })}</Badge>}
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <Badge variant="destructive" className="accounting-status-badge">{t('listStatus.failed')}</Badge>
                            {list.error && <p className="text-xs text-destructive">{list.error}</p>}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {editor && (
                          <Button variant="ghost" size="sm" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" disabled={removeList.isPending} onClick={() => removeList.mutate({ listId: list.id })}>
                            {t('remove')}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </DataTable>
              </div>
            )}
          </section>

          {doneLists.length > 0 && (
            <>
              {skippedTotal > 0 && (
                <Alert role="alert" className="border-warning/30 bg-warning/10 text-warning">
                  <AlertTitle>{t('incompleteTitle', { count: skippedTotal })}</AlertTitle>
                  <AlertDescription>
                    <p>{t('incompleteHint')}</p>
                    <ul className="mt-1 list-disc pl-5">
                      {skipped.slice(0, SKIPPED_SHOWN).map((s) => (
                        <li key={`${s.filename}-${s.rowNo}`}>{t('skippedRow', { file: s.filename, row: String(s.rowNo), reason: t(`skipReasons.${s.reason}`) })}</li>
                      ))}
                    </ul>
                    {skippedTotal > Math.min(skipped.length, SKIPPED_SHOWN) && <p className="mt-1">{t('skippedMore', { count: skippedTotal - Math.min(skipped.length, SKIPPED_SHOWN) })}</p>}
                  </AlertDescription>
                </Alert>
              )}
              {droppedTotal > 0 && (
                <Alert>
                  <AlertTitle>{t(`${sx}droppedTitle`, { count: droppedTotal })}</AlertTitle>
                  <AlertDescription>
                    <p>{t(`${sx}droppedHint`)}</p>
                    <ul className="mt-1 list-disc pl-5">
                      {droppedLists.flatMap((l) => [
                        ...(l.ownSalesCount > 0 ? [<li key={`${l.id}-own`}>{t(`${sx}droppedOwnSales`, { file: l.filename, count: l.ownSalesCount })}</li>] : []),
                        ...(l.otherBuyerCount > 0 ? [<li key={`${l.id}-other`}>{t(`${sx}droppedOtherBuyers`, { file: l.filename, count: l.otherBuyerCount })}</li>] : []),
                      ])}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}
              <section aria-label={t('summaryTitle')} className="space-y-4">
                {data.threeWayVnd && (
                  <div className="space-y-3" data-testid="portal-three-way-vnd">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h2 className="text-base font-semibold text-foreground">{t('threeWay.title')}</h2>
                        <p className="text-xs text-muted-foreground">{t('threeWay.subtitle')}</p>
                      </div>
                      <Button
                        variant="ghost"
                        className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                        loading={exportXlsx.isPending}
                        disabled={exportXlsx.isPending || !entity.ready}
                        onClick={() => {
                          exportXlsx.reset();
                          exportXlsx.mutate();
                        }}
                        data-testid="portal-export-xlsx"
                      >
                        {t('threeWay.exportXlsx')}
                      </Button>
                    </div>
                    {exportXlsx.error && (
                      <div className="accounting-panel-reveal">
                        <ErrorText>{errorMessage(exportXlsx.error)}</ErrorText>
                      </div>
                    )}
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:grid-cols-5">
                      <Card className="block p-4">
                        <p className="text-xs text-subtle-foreground">{t('threeWay.portalCard')}</p>
                        <p className="mt-1 text-lg font-semibold text-foreground tabular-nums">{f.money(data.threeWayVnd.portalTotalVnd, 'VND')}</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">{t('threeWay.invoiceCount', { count: data.threeWayVnd.portalCount })}</p>
                      </Card>
                      <Card className="block p-4">
                        <p className="text-xs text-subtle-foreground">{t('threeWay.filesCard')}</p>
                        <p className="mt-1 text-lg font-semibold text-foreground tabular-nums">{f.money(data.threeWayVnd.filesTotalVnd, 'VND')}</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">{t('threeWay.invoiceCount', { count: data.threeWayVnd.filesCount })}</p>
                      </Card>
                      <Card className="block p-4">
                        <p className="text-xs text-subtle-foreground">{t('threeWay.booksCard')}</p>
                        <p className="mt-1 text-lg font-semibold text-foreground tabular-nums">{f.money(data.threeWayVnd.booksTotalVnd, 'VND')}</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">{t('threeWay.invoiceCount', { count: data.threeWayVnd.booksCount })}</p>
                      </Card>
                      <Card className="block p-4">
                        <p className="text-xs text-subtle-foreground">{t('threeWay.portalMinusFiles')}</p>
                        <p className={`mt-1 text-lg font-semibold tabular-nums ${isZeroMoney(data.threeWayVnd.portalMinusFilesVnd) ? 'text-success' : 'text-warning'}`}>
                          {f.money(data.threeWayVnd.portalMinusFilesVnd, 'VND')}
                        </p>
                        <p className="mt-0.5 text-xs text-muted-foreground">{t('threeWay.portalMinusFilesHint')}</p>
                      </Card>
                      <Card className="block p-4">
                        <p className="text-xs text-subtle-foreground">{t('threeWay.portalMinusBooks')}</p>
                        <p className={`mt-1 text-lg font-semibold tabular-nums ${isZeroMoney(data.threeWayVnd.portalMinusBooksVnd) ? 'text-success' : 'text-warning'}`}>
                          {f.money(data.threeWayVnd.portalMinusBooksVnd, 'VND')}
                        </p>
                        <p className="mt-0.5 text-xs text-muted-foreground">{t('threeWay.portalMinusBooksHint')}</p>
                      </Card>
                    </div>
                    {data.threeWayVnd.excludedForeignCount > 0 && (
                      <p className="text-xs text-muted-foreground">{t('threeWay.excludedForeign', { count: data.threeWayVnd.excludedForeignCount })}</p>
                    )}
                    <div className="flex flex-wrap gap-2" role="group" aria-label={t('filters.label')}>
                      {PORTAL_FILTER_KEYS.map((key) => {
                        const active = filterKey === key;
                        const pillCount = filterPillCount(data.channelCounts, key);
                        return (
                          <Button
                            key={key}
                            type="button"
                            size="sm"
                            variant={active ? 'default' : 'outline'}
                            className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
                            aria-pressed={active}
                            onClick={() => setFilterKey(key)}
                            data-testid={`portal-filter-${key}`}
                          >
                            {t(`filters.${key}`)}
                            {pillCount !== null ? ` (${f.number(pillCount)})` : ''}
                          </Button>
                        );
                      })}
                    </div>
                    {data.categoryCounts && (
                      <div className="flex flex-wrap gap-2" role="group" aria-label={t('categories.filterLabel')} data-testid="portal-category-filters">
                        {PORTAL_CATEGORY_FILTER_KEYS.map((key) => {
                          const active = categoryKey === key;
                          const pillCount = categoryPillCount(data.categoryCounts, key);
                          return (
                            <Button
                              key={key}
                              type="button"
                              size="sm"
                              variant={active ? 'default' : 'outline'}
                              className="min-h-11 px-3 focus-visible:ring-2 focus-visible:ring-ring"
                              aria-pressed={active}
                              onClick={() => setCategoryKey(key)}
                              data-testid={`portal-category-${key}`}
                            >
                              {t(`categories.${key}`)}
                              {pillCount !== null ? ` (${f.number(pillCount)})` : ''}
                            </Button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {(
                    [
                      ['missing', data.summary.missing],
                      ['amount_mismatch', data.summary.amountMismatch],
                      ['void_in_ludy', data.summary.voidInLudy],
                      ['not_on_portal', data.summary.notOnPortal],
                    ] as const
                  ).map(([outcome, count]) => (
                    <Card key={outcome} className="block p-4">
                      <p className="text-xs text-subtle-foreground">{t(`${sx}tiles.${outcome}`)}</p>
                      <p className={`mt-1 text-2xl font-semibold tabular-nums ${count > 0 ? 'text-warning' : 'text-foreground'}`}>{f.number(count)}</p>
                    </Card>
                  ))}
                </div>
                <PortalThreeWayBriefCard
                  period={period}
                  legalEntityId={activeEntityId}
                  direction={direction}
                  enabled={entity.ready && doneLists.length > 0}
                />
              </section>
              <div className="space-y-1 text-sm text-muted-foreground">
                <p>{t(`${sx}summaryLine`, { portal: data.summary.portalInvoices, matched: data.summary.matched, inbox: data.summary.inInbox })}</p>
                {data.summary.unvaluedCount > 0 && (
                  <p className="text-warning" data-testid="portal-unvalued-summary">
                    {t(`${sx}unvaluedSummary`, { count: data.summary.unvaluedCount })}
                  </p>
                )}
              </div>
              {!sales && (
                <MissingInvoiceRequest key={`${period}:${activeEntityId ?? ''}`} period={period} missing={data.summary.missing} editor={editor} canManage={org.data?.role === 'owner' || org.data?.role === 'admin'} slug={slug} legalEntityId={activeEntityId} />
              )}
              {SECTIONS.map(({ outcome, folded }) => {
                const items = grouped.get(outcome) ?? [];
                return items.length > 0 ? <Section key={outcome} outcome={outcome} items={items} total={outcomeTotal(data.summary, outcome)} folded={folded} slug={slug} direction={direction} /> : null;
              })}
              {data.items.length > 0 && data.summary.missing + data.summary.amountMismatch + data.summary.voidInLudy + data.summary.notOnPortal + data.summary.void + data.summary.unvaluedCount === 0 && (
                <Empty title={t('allClear')} hint={t(`${sx}allClearHint`)} />
              )}
            </>
          )}
        </div>
      ) : null}
              </>
            )}
          </TabsContent>
        ))}
      </Tabs>
    </>
  );
}
