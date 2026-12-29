// SPDX-License-Identifier: AGPL-3.0-only
// The Email screen (email plan docs/plan/email.md sections 3.4, 3.6 & 3.12, issues #540, #542), in the Marketing group of Engage:
// - Contacts & Consent: search contacts, add contact + explicit consent, change topic subscriptions, inspect append-only consent history.
// - Topics & Hosted Forms: create/manage consent topics and hosted signup forms (/-/f/<slug>).
// - CSV Import: parse CSV, preview classification/suppressions, and import with double opt-in (default) or attested Decree 91/2020 + PDPL consent.
// - Sender domains: verify SPF, DKIM and DMARC for org sending domains.
import { useMutation, useQuery, type QueryKey } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  EMAIL_CONSENT_ORIGINS,
  EMAIL_IMPORT_MAX_ROWS,
  type EmailConsentOrigin,
  type EmailContact,
  type EmailImportCommitResult,
  type EmailImportConsentMode,
  type EmailImportPreviewResult,
  type EmailImportRowInput,
  type EmailSenderDomain,
  type EmailSignupForm,
  type EmailSubscriptionStatus,
  type EmailSubscriptionSummary,
  type EmailTopic,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { EmailApiUsagePanel } from '../components/email-api-usage-panel.tsx';
import { EmailAudiencesPanel } from '../components/email-audiences-panel.tsx';
import { EmailDeliverabilityHealthCard } from '../components/email-deliverability-health-card.tsx';
import { EmailProviderSettingsCard } from '../components/email-provider-settings-card.tsx';
import { EmailCampaignsPanel } from '../components/email-campaigns-panel.tsx';
import { EmailMessagesPanel } from '../components/email-messages-panel.tsx';
import { EmailSequencesPanel } from '../components/email-sequences-panel.tsx';
import { JourneyBuilderPanel } from '../components/marketing/journey-builder.tsx';
import { EmailSignupFormsPanel } from '../components/email-signup-forms-panel.tsx';
import { EmailSuppressionsCard } from '../components/email-suppressions-card.tsx';
import type { EmailTemplateSeed } from '../components/email-template-picker.tsx';
import { EmailTemplatesPanel } from '../components/email-templates-panel.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, Field, PageHeader, TableSkeleton, focusFirstInvalid, useFieldErrors } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { serverOrigin } from '../lib/api-base.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { DEFAULT_EMAIL_TAB, parseEmailSearch, type EmailTab } from '../lib/email-search.ts';
import { isSameOrgForCache } from '../lib/optimistic-session.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

export function hostedSignupFormUrl(slug: string, origin: string = serverOrigin()): string {
  return `${origin}/-/f/${slug}`;
}

const refreshDomains = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.email.domains.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.email.deliverabilityHealth.key() }),
  ]);
const refreshTopics = () => queryClient.invalidateQueries({ queryKey: orpc.email.topics.key() });
const refreshContacts = () => queryClient.invalidateQueries({ queryKey: orpc.email.contacts.key() });

const STATUS_VARIANT = { pending: 'outline', verified: 'secondary', failing: 'destructive' } as const;
const SUB_VARIANT: Record<EmailSubscriptionStatus, 'outline' | 'secondary' | 'destructive'> = {
  pending: 'outline',
  subscribed: 'secondary',
  unsubscribed: 'destructive',
};

const POLL_MS = 15_000;
const WATCH_MS = 90_000;

export function parseCsvRecords(
  raw: string,
  onRecord: (record: string[]) => boolean | void,
): { unterminated: boolean; stoppedEarly: boolean } {
  const start = raw.charCodeAt(0) === 0xfeff ? 1 : 0;
  let row: string[] = [];
  let cur = '';
  let inQuotes = false;
  let stoppedEarly = false;

  const pushCell = () => {
    row.push(cur.trim());
    cur = '';
  };
  const pushRow = (): boolean => {
    pushCell();
    if (row.some((cell) => cell.length > 0)) {
      if (onRecord(row) === false) {
        stoppedEarly = true;
        row = [];
        return false;
      }
    }
    row = [];
    return true;
  };

  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else if (ch === '\r') {
        if (raw[i + 1] === '\n') i += 1;
        cur += '\n';
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur.trim() === '') {
      cur = '';
      inQuotes = true;
    } else if (ch === ',') {
      pushCell();
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && raw[i + 1] === '\n') i += 1;
      if (!pushRow()) {
        return { unterminated: false, stoppedEarly: true };
      }
    } else {
      cur += ch;
    }
  }
  if (!stoppedEarly && (cur.length > 0 || row.length > 0)) {
    pushRow();
  }
  return { unterminated: stoppedEarly ? false : inQuotes, stoppedEarly };
}

const CSV_BASES = new Set(['none', 'form', 'in_person', 'api']);
const CSV_EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function localDateInputValue(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function localDateStartIso(dateStr: string, timeStr?: string): string | null {
  const trimmedDate = dateStr.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) return null;
  const [y, m, d] = trimmedDate.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m! < 1 || m! > 12 || d! < 1 || d! > 31) {
    return null;
  }
  const trimmedTime = timeStr?.trim();
  let hh = 0;
  let mm = 0;
  let ss = 0;
  if (trimmedTime) {
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(trimmedTime)) return null;
    [hh, mm, ss = 0] = trimmedTime.split(':').map(Number) as [number, number, number?];
    if (!Number.isInteger(hh) || !Number.isInteger(mm) || !Number.isInteger(ss) || hh > 23 || mm > 59 || ss > 59) {
      return null;
    }
  }
  const dt = new Date(y!, m! - 1, d!, hh, mm, ss, 0);
  if (Number.isNaN(dt.getTime()) || dt.getFullYear() !== y || dt.getMonth() !== m! - 1 || dt.getDate() !== d) {
    return null;
  }
  return dt.toISOString();
}

export interface EmailCsvParseResult {
  rows: EmailImportRowInput[];
  totalRows: number;
  exceededLimit: boolean;
  unterminatedQuote: boolean;
}

export function parseEmailCsvWithMeta(raw: string): EmailCsvParseResult {
  let headerProcessed = false;
  let eIdx = 0;
  let nIdx = -1;
  let bIdx = -1;
  const rows: EmailImportRowInput[] = [];
  let exceededLimit = false;

  const { unterminated } = parseCsvRecords(raw, (cells) => {
    if (!headerProcessed) {
      headerProcessed = true;
      const first = cells.map((c) => c.toLowerCase());
      const detectedEmailCol = first.findIndex((c) => CSV_EMAIL_LIKE.test(c));
      const firstHasEmailCell = detectedEmailCol !== -1;
      const emailCol = firstHasEmailCell ? -1 : first.findIndex((h) => h === 'email' || h === 'e-mail' || h === 'mail');
      const nameCol = firstHasEmailCell
        ? -1
        : first.findIndex((h) => h === 'name' || h === 'full_name' || h === 'fullname' || h === 'ten' || h === 'họ tên' || h === 'ho ten');
      const basisCol = firstHasEmailCell ? -1 : first.findIndex((h) => h === 'basis' || h === 'consent_basis' || h === 'can_cu' || h === 'căn cứ');
      const hasHeader = !firstHasEmailCell && (emailCol !== -1 || nameCol !== -1 || basisCol !== -1);

      if (firstHasEmailCell) {
        eIdx = detectedEmailCol;
        nIdx = first.findIndex((_, idx) => idx !== eIdx);
      } else {
        eIdx = emailCol !== -1 ? emailCol : 0;
        nIdx = nameCol !== -1 ? nameCol : !hasHeader ? 1 : -1;
      }
      bIdx = basisCol;

      if (hasHeader) {
        return true;
      }
    }

    const email = cells[eIdx] ?? '';
    if (!email) {
      return true;
    }
    const name = nIdx >= 0 ? (cells[nIdx] || null) : null;
    const rawBasis = bIdx >= 0 ? (cells[bIdx]?.toLowerCase() ?? '') : '';
    const basis = bIdx >= 0 ? (CSV_BASES.has(rawBasis) ? (rawBasis as EmailImportRowInput['basis']) : ('none' as const)) : undefined;
    rows.push({ email, ...(name ? { name } : {}), ...(basis ? { basis } : {}) });
    if (rows.length > EMAIL_IMPORT_MAX_ROWS) {
      exceededLimit = true;
      return false;
    }
    return true;
  });

  if (unterminated) {
    return { rows: [], totalRows: 0, exceededLimit: false, unterminatedQuote: true };
  }
  return {
    rows,
    totalRows: rows.length,
    exceededLimit,
    unterminatedQuote: false,
  };
}

export function parseEmailCsv(raw: string): EmailImportRowInput[] {
  return parseEmailCsvWithMeta(raw).rows;
}

function DomainCard({ domain, onChecked }: { domain: EmailSenderDomain; onChecked: () => void }) {
  const t = useTranslations('email');
  const { dateTime } = useFormat();
  const check = useMutation(
    orpc.email.checkDomain.mutationOptions({
      onSuccess: async () => {
        toast(t('checkQueued'));
        onChecked();
        await refreshDomains();
      },
    }),
  );
  const setDefault = useMutation(
    orpc.email.setDefaultDomain.mutationOptions({
      onSuccess: async () => {
        toast(t('defaultSetToast', { domain: domain.domain }));
        await refreshDomains();
      },
    }),
  );
  const remove = useMutation(
    orpc.email.removeDomain.mutationOptions({
      onSuccess: async () => {
        toast(t('removedToast'));
        await refreshDomains();
      },
    }),
  );
  return (
    <Card padding="md" className="space-y-3" data-testid="email-domain">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-medium text-foreground">{domain.domain}</h2>
          <Badge variant={STATUS_VARIANT[domain.status]}>{t(`status.${domain.status}`)}</Badge>
          {domain.isDefault && (
            <Badge variant="default" data-testid="email-domain-default-badge">
              {t('defaultDomainBadge')}
            </Badge>
          )}
          {domain.marketingReady && <Badge variant="outline">{t('marketingReady')}</Badge>}
          {domain.dmarcPolicy && (
            <Badge variant="outline" data-testid="email-domain-dmarc-badge">
              {t(`dmarcPolicyBadge.${domain.dmarcPolicy}`)}
            </Badge>
          )}
          <InfoPopover label={t('statusHelpLabel')} title={t(`status.${domain.status}`)}>
            <p>{t(`explain.${domain.status}`)}</p>
          </InfoPopover>
        </div>
        <div className="flex flex-wrap gap-2">
          {domain.status === 'verified' && !domain.isDefault && (
            <Button
              type="button"
              variant="outline"
              className={TOUCH_BUTTON}
              aria-label={t('setDefaultFor', { domain: domain.domain })}
              data-testid="email-domain-set-default-btn"
              disabled={setDefault.isPending}
              onClick={() => setDefault.mutate({ id: domain.id, idempotencyKey: crypto.randomUUID() })}
            >
              {t('setDefault')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            className={TOUCH_BUTTON}
            aria-label={t('checkNowFor', { domain: domain.domain })}
            disabled={check.isPending}
            onClick={() => check.mutate({ id: domain.id, idempotencyKey: crypto.randomUUID() })}
          >
            {t('checkNow')}
          </Button>
          <ConfirmDialog
            title={t('removeTitle', { domain: domain.domain })}
            render={<Button type="button" variant="outline" className={TOUCH_BUTTON} aria-label={t('removeFor', { domain: domain.domain })} />}
            disabled={remove.isPending}
            description={t('removeBody')}
            confirm={t('removeConfirm')}
            cancel={t('keep')}
            destructive
            onConfirm={() => remove.mutate({ id: domain.id, idempotencyKey: crypto.randomUUID() })}
          >
            {t('remove')}
          </ConfirmDialog>
        </div>
      </div>
      {domain.heldElsewhere && <ErrorText>{t('heldElsewhere')}</ErrorText>}
      {domain.checkError && <p className="text-sm text-muted-foreground">{t(domain.status === 'failing' ? 'dnsUnavailableFailing' : 'dnsUnavailable')}</p>}
      {domain.status === 'failing' && domain.failingSince && <ErrorText>{t('failingBody', { since: dateTime(domain.failingSince) })}</ErrorText>}
      <p className="text-xs text-subtle-foreground">{domain.checkedAt ? t('checkedAt', { at: dateTime(domain.checkedAt) }) : t('notCheckedYet')}</p>
      <Table>
        <TableCaption className="sr-only">{t('recordsCaption', { domain: domain.domain })}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('recordPurpose')}</TableHead>
            <TableHead scope="col">{t('recordName')}</TableHead>
            <TableHead scope="col">{t('recordValue')}</TableHead>
            <TableHead scope="col">{t('recordFound')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {domain.records.map((record) => (
            <TableRow key={record.purpose} className="align-top">
              <TableHead scope="row" className="font-normal">
                {t(`purpose.${record.purpose}`)}
              </TableHead>
              <TableCell className="font-mono text-xs whitespace-normal break-all">{record.name}</TableCell>
              <TableCell className="font-mono text-xs whitespace-normal break-all">{record.value}</TableCell>
              <TableCell>{record.ok === null ? t('foundUnknown') : record.ok ? t('foundYes') : t('foundNo')}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {check.error && <ErrorText>{errorMessage(check.error)}</ErrorText>}
      {setDefault.error && <ErrorText>{errorMessage(setDefault.error)}</ErrorText>}
      {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
    </Card>
  );
}

function AddDomain() {
  const t = useTranslations('email');
  const [domain, setDomain] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const fields = useFieldErrors<'domain'>(() => (domain.trim() ? null : t('domainNeeded')));
  const add = useMutation(
    orpc.email.addDomain.mutationOptions({
      onSuccess: async () => {
        setDomain('');
        fields.reset();
        toast(t('addedToast'));
        await refreshDomains();
      },
    }),
  );
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['domain'])) {
      focusFirstInvalid(form.current);
      return;
    }
    add.mutate({ domain: domain.trim() });
  };
  return (
    <form ref={form} className="space-y-3" onSubmit={submit} noValidate>
      <h2 className="text-sm font-medium text-muted-foreground">{t('addTitle')}</h2>
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t('domainLabel')} hint={t('domainHint')} error={fields.of('domain')} className="min-w-56 flex-1">
          {(control) => (
            <Input
              {...control}
              maxLength={253}
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="congty.vn"
              value={domain}
              onChange={(e) => {
                setDomain(e.target.value);
                fields.edit('domain');
              }}
            />
          )}
        </Field>
        <Button type="submit" className={TOUCH_BUTTON} disabled={add.isPending}>
          {t('add')}
        </Button>
      </div>
      {add.error && <ErrorText>{errorMessage(add.error)}</ErrorText>}
    </form>
  );
}

function ConsentHistoryContent({ contact }: { contact: EmailContact }) {
  const t = useTranslations('email.contacts');
  const { dateTime } = useFormat();
  const history = useQuery(orpc.email.consentHistory.queryOptions({ input: { contactPointId: contact.id, limit: 100 } }));

  if (history.isError) return <ErrorText>{errorMessage(history.error)}</ErrorText>;
  if (!history.data) return <CardSkeleton />;
  if (history.data.events.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('historyEmpty')}</p>;
  }

  return (
    <ul className="divide-y divide-border text-sm">
      {history.data.events.map((ev) => (
        <li key={ev.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={ev.action === 'opt_out' ? 'destructive' : ev.action === 'confirm' ? 'secondary' : 'outline'}>{t(`action.${ev.action}`)}</Badge>
              <span className="font-medium text-foreground">{ev.topicName}</span>
              <span className="text-xs text-muted-foreground">{t(`basis.${ev.basis}`)}</span>
            </div>
            <p className="text-xs text-muted-foreground font-mono">{ev.source}</p>
          </div>
          <span className="text-xs text-subtle-foreground">{dateTime(ev.occurredAt)}</span>
        </li>
      ))}
    </ul>
  );
}

function ConsentHistoryPanel({ contact, onClose }: { contact: EmailContact | null; onClose: () => void }) {
  const t = useTranslations('email.contacts');
  const tCommon = useTranslations('common');
  return (
    <Sheet open={contact !== null} onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}>
      <SheetContent closeLabel={tCommon('close')} className="sm:max-w-lg" data-testid="email-consent-history">
        {contact && (
          <>
            <SheetHeader>
              <SheetTitle>{t('historyTitle', { email: contact.valueNorm ?? contact.partyName })}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <ConsentHistoryContent contact={contact} />
            </SheetBody>
            <SheetFooter>
              <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={onClose}>
                {t('historyClose')}
              </Button>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function isContactListCache(data: unknown): data is { contacts: readonly EmailContact[] } {
  return Boolean(
    data &&
      typeof data === 'object' &&
      'contacts' in data &&
      Array.isArray((data as { contacts?: unknown }).contacts),
  );
}

function findContactSubscriptionStatus(
  data: unknown,
  contactPointId: string,
  topicId: string,
): EmailSubscriptionStatus | undefined {
  if (!isContactListCache(data)) return undefined;
  const contact = data.contacts.find((c: EmailContact) => c.id === contactPointId);
  return contact?.subscriptions.find((s: EmailSubscriptionSummary) => s.topicId === topicId)?.status;
}

function patchContactSubscription(
  data: unknown,
  contactPointId: string,
  topicId: string,
  status: EmailSubscriptionStatus,
): unknown {
  if (!isContactListCache(data)) return data;
  return {
    ...data,
    contacts: data.contacts.map((contact: EmailContact) =>
      contact.id !== contactPointId
        ? contact
        : {
            ...contact,
            subscriptions: contact.subscriptions.map((sub: EmailSubscriptionSummary) =>
              sub.topicId === topicId ? { ...sub, status } : sub,
            ),
          },
    ),
  };
}

function ContactsTab({ topics, orgSlug }: { topics: EmailTopic[]; orgSlug?: string | undefined }) {
  const t = useTranslations('email.contacts');
  const tCommon = useTranslations('common');
  const tFilters = useTranslations('social.filters');
  const [addOpen, setAddOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [topicFilter, setTopicFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | EmailSubscriptionStatus>('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [basis, setBasis] = useState<'in_person' | 'form' | 'api'>('in_person');
  const [source, setSource] = useState<'' | EmailConsentOrigin>('');
  const [selectedTopics, setSelectedTopics] = useState<string[]>([]);
  const [historyContact, setHistoryContact] = useState<EmailContact | null>(null);
  const activeSessionRef = useRef({ slug: orgSlug, mounted: true });
  activeSessionRef.current.slug = orgSlug;
  useEffect(() => {
    activeSessionRef.current.mounted = true;
    return () => {
      activeSessionRef.current.mounted = false;
    };
  }, []);
  const pendingSubsRef = useRef<Set<string>>(new Set());
  const [pendingSubs, setPendingSubs] = useState<ReadonlySet<string>>(() => new Set());
  const [subErrors, setSubErrors] = useState<Readonly<Record<string, string>>>({});
  const setSubPending = (key: string, active: boolean) => {
    if (active) pendingSubsRef.current.add(key);
    else pendingSubsRef.current.delete(key);
    if (activeSessionRef.current.mounted) setPendingSubs(new Set(pendingSubsRef.current));
  };
  const searchId = useId();
  const topicFilterId = useId();
  const statusFilterId = useId();
  const basisId = useId();
  const sourceSelectId = useId();

  const contactsQuery = useQuery(
    orpc.email.contacts.queryOptions({
      input: {
        ...(search.trim() ? { query: search.trim() } : {}),
        ...(topicFilter ? { topicId: topicFilter } : {}),
        ...(statusFilter ? { status: statusFilter } : {}),
        limit: 100,
      },
    }),
  );

  const createContact = useMutation(
    orpc.email.createContact.mutationOptions({
      onSuccess: async () => {
        setName('');
        setEmail('');
        setSource('');
        setSelectedTopics([]);
        setAddOpen(false);
        toast(t('addedToast'));
        await refreshContacts();
        await refreshTopics();
      },
    }),
  );

  const changeSub = useMutation(
    orpc.email.changeSubscription.mutationOptions({
      onMutate: async (vars) => {
        const subKey = `${vars.contactPointId}:${vars.topicId}`;
        const sessionSlug = activeSessionRef.current.slug;
        setSubPending(subKey, true);
        setSubErrors((curr) => {
          if (!(subKey in curr)) return curr;
          const next = { ...curr };
          delete next[subKey];
          return next;
        });
        await queryClient.cancelQueries({ queryKey: orpc.email.contacts.key() });
        const prevByKey = new Map<QueryKey, EmailSubscriptionStatus>();
        for (const [key, data] of queryClient.getQueriesData({ queryKey: orpc.email.contacts.key() })) {
          const prevStatus = findContactSubscriptionStatus(data, vars.contactPointId, vars.topicId);
          if (prevStatus) prevByKey.set(key, prevStatus);
        }
        const nextStatus: EmailSubscriptionStatus = vars.action === 'opt_out' ? 'unsubscribed' : 'subscribed';
        queryClient.setQueriesData({ queryKey: orpc.email.contacts.key() }, (old: unknown) =>
          patchContactSubscription(old, vars.contactPointId, vars.topicId, nextStatus),
        );
        return { subKey, sessionSlug, prevByKey };
      },
      onError: (err, vars, ctx) => {
        if (!ctx || !isSameOrgForCache(activeSessionRef.current, ctx.sessionSlug)) return;
        const { prevByKey, subKey } = ctx;
        for (const [key, prevStatus] of prevByKey) {
          queryClient.setQueryData(key, (current: unknown) =>
            patchContactSubscription(current, vars.contactPointId, vars.topicId, prevStatus),
          );
        }
        if (activeSessionRef.current.mounted && activeSessionRef.current.slug === ctx.sessionSlug) {
          setSubErrors((curr) => ({ ...curr, [subKey]: errorMessage(err) }));
        }
      },
      onSuccess: () => {
        toast(t('updatedToast'));
      },
      onSettled: async (_data, _err, vars, ctx) => {
        const subKey = ctx?.subKey ?? `${vars.contactPointId}:${vars.topicId}`;
        setSubPending(subKey, false);
        if (
          isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug) &&
          pendingSubsRef.current.size === 0
        ) {
          await refreshContacts();
          await refreshTopics();
        }
      },
    }),
  );

  const activeTopics = topics.filter((tp) => tp.archivedAt === null);

  const submitAdd = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!email.trim()) return;
    createContact.mutate({
      email: email.trim(),
      ...(name.trim() ? { name: name.trim() } : {}),
      topicIds: selectedTopics,
      consentBasis: basis,
      ...(source ? { consentSource: source } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-medium text-foreground">{t('listTitle')}</h2>
        <Button type="button" className={TOUCH_BUTTON} onClick={() => setAddOpen(true)}>
          {t('newButton')}
        </Button>
      </div>

      <FilterBar
        search={
          <div className="min-w-48 flex-1 space-y-1.5 sm:max-w-xs">
            <label htmlFor={searchId} className="block text-sm font-medium text-foreground">
              {t('searchLabel')}
            </label>
            <Input id={searchId} value={search} placeholder={t('searchPlaceholder')} onChange={(e) => setSearch(e.target.value)} />
          </div>
        }
        filters={
          <>
            <div className="space-y-1.5">
              <label htmlFor={topicFilterId} className="block text-sm font-medium text-foreground">
                {t('topicFilter')}
              </label>
              <NativeSelect id={topicFilterId} value={topicFilter} onChange={(e) => setTopicFilter(e.target.value)}>
                <NativeSelectOption value="">{t('allTopics')}</NativeSelectOption>
                {topics.map((tp) => (
                  <NativeSelectOption key={tp.id} value={tp.id}>
                    {tp.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={statusFilterId} className="block text-sm font-medium text-foreground">
                {t('statusFilter')}
              </label>
              <NativeSelect id={statusFilterId} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as '' | EmailSubscriptionStatus)}>
                <NativeSelectOption value="">{t('allStatuses')}</NativeSelectOption>
                <NativeSelectOption value="subscribed">{t('subStatus.subscribed')}</NativeSelectOption>
                <NativeSelectOption value="pending">{t('subStatus.pending')}</NativeSelectOption>
                <NativeSelectOption value="unsubscribed">{t('subStatus.unsubscribed')}</NativeSelectOption>
              </NativeSelect>
            </div>
          </>
        }
        hasActiveFilters={Boolean(search.trim() || topicFilter || statusFilter)}
        onClearAll={() => {
          setSearch('');
          setTopicFilter('');
          setStatusFilter('');
        }}
        clearLabel={tFilters('clear')}
      />

      {contactsQuery.isError ? (
        <ErrorText>{t('loadError')}</ErrorText>
      ) : !contactsQuery.data ? (
        <TableSkeleton columns={4} rows={5} />
      ) : contactsQuery.data.contacts.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <DataTable
          head={[t('colContact'), t('colEmail'), t('colSubscriptions'), t('colActions')]}
          stacked
          fit
        >
          {contactsQuery.data.contacts.map((contact) => (
            <TableRow key={contact.id} data-testid="email-contact-row">
              <TableCell data-label={t('colContact')}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">{contact.partyName}</span>
                  {contact.suppressed && <Badge variant="destructive">{t('suppressedBadge', { reason: contact.suppressionReason ?? '' })}</Badge>}
                  {contact.erasedAt && <Badge variant="outline">{t('erasedBadge')}</Badge>}
                </div>
              </TableCell>
              <TableCell data-label={t('colEmail')} className="font-mono text-xs text-muted-foreground">
                {contact.valueNorm ?? '-'}
              </TableCell>
              <TableCell data-label={t('colSubscriptions')}>
                {contact.subscriptions.length === 0 ? (
                  <span className="text-xs text-muted-foreground">{t('noSubscriptions')}</span>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {contact.subscriptions.map((sub) => (
                      <div key={sub.id} className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-0.5 text-xs">
                        <span className="font-medium text-foreground">{sub.topicName}</span>
                        <Badge variant={SUB_VARIANT[sub.status]}>{t(`subStatus.${sub.status}`)}</Badge>
                        {!contact.erasedAt && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className={`${TOUCH_BUTTON} px-2 text-xs`}
                            disabled={pendingSubs.has(`${contact.id}:${sub.topicId}`)}
                            onClick={() =>
                              changeSub.mutate({
                                contactPointId: contact.id,
                                topicId: sub.topicId,
                                action: sub.status === 'subscribed' ? 'opt_out' : 'opt_in',
                                basis: 'in_person',
                                idempotencyKey: crypto.randomUUID(),
                              })
                            }
                          >
                            {sub.status === 'subscribed' ? t('optOutAction') : t('optInAction')}
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </TableCell>
              <TableCell data-label={t('colActions')}>
                <Button type="button" variant="outline" size="sm" className={TOUCH_BUTTON} onClick={() => setHistoryContact(contact)}>
                  {t('historyButton')}
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}
      {Object.values(subErrors).map((msg, idx) => (
        <ErrorText key={`${idx}:${msg}`}>{msg}</ErrorText>
      ))}

      <Sheet
        open={addOpen}
        onOpenChange={(open) => {
          setAddOpen(open);
          if (!open) {
            setName('');
            setEmail('');
            setBasis('in_person');
            setSource('');
            setSelectedTopics([]);
            createContact.reset();
          }
        }}
      >
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-lg" data-testid="email-contact-add-sheet">
          <SheetHeader>
            <SheetTitle>{t('addTitle')}</SheetTitle>
          </SheetHeader>
          <form className="flex min-h-0 flex-1 flex-col" onSubmit={submitAdd}>
            <SheetBody className="space-y-4">
              <Field label={t('emailLabel')}>
                {(control) => (
                  <Input {...control} type="email" required maxLength={254} placeholder="lan@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
                )}
              </Field>
              <Field label={t('nameLabel')}>
                {(control) => <Input {...control} maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}
              </Field>
              <div className="space-y-1.5">
                <label htmlFor={basisId} className="block text-sm font-medium text-foreground">
                  {t('basisLabel')}
                </label>
                <NativeSelect id={basisId} className="min-h-11 w-full" value={basis} onChange={(e) => setBasis(e.target.value as 'in_person' | 'form' | 'api')}>
                  <NativeSelectOption value="in_person">{t('basis.in_person')}</NativeSelectOption>
                  <NativeSelectOption value="form">{t('basis.form')}</NativeSelectOption>
                  <NativeSelectOption value="api">{t('basis.api')}</NativeSelectOption>
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <label htmlFor={sourceSelectId} className="block text-sm font-medium text-foreground">
                  {t('sourceLabel')}
                </label>
                <NativeSelect id={sourceSelectId} className="min-h-11 w-full" value={source} onChange={(e) => setSource(e.target.value as '' | EmailConsentOrigin)}>
                  <NativeSelectOption value="">{t('originDefault')}</NativeSelectOption>
                  {EMAIL_CONSENT_ORIGINS.map((origin) => (
                    <NativeSelectOption key={origin} value={origin}>
                      {t(`origins.${origin}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              {activeTopics.length > 0 && (
                <fieldset className="space-y-1.5">
                  <legend className="text-sm font-medium text-foreground">{t('topicsSelectLabel')}</legend>
                  <div className="flex flex-wrap gap-3">
                    {activeTopics.map((tp) => {
                      const checked = selectedTopics.includes(tp.id);
                      return (
                        <label key={tp.id} className="inline-flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
                          <Checkbox
                            checked={checked}
                            onCheckedChange={(next) =>
                              setSelectedTopics((prev) => (next === true ? [...prev, tp.id] : prev.filter((id) => id !== tp.id)))
                            }
                          />
                          <span>{tp.name}</span>
                        </label>
                      );
                    })}
                  </div>
                </fieldset>
              )}
              {createContact.error && <ErrorText>{errorMessage(createContact.error)}</ErrorText>}
            </SheetBody>
            <SheetFooter>
              <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => setAddOpen(false)}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" className={TOUCH_BUTTON} disabled={createContact.isPending || !email.trim()}>
                {t('addButton')}
              </Button>
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>

      <ConsentHistoryPanel contact={historyContact} onClose={() => setHistoryContact(null)} />
    </div>
  );
}

function TopicsFormsTab({ canManage, topics, forms }: { canManage: boolean; topics: EmailTopic[]; forms: EmailSignupForm[] }) {
  const t = useTranslations('email.topicsTab');
  const [topicName, setTopicName] = useState('');
  const [preferenceText, setPreferenceText] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [newWelcomeTemplateId, setNewWelcomeTemplateId] = useState('');

  const createWelcomeSelectId = useId();

  const templatesQuery = useQuery({
    ...orpc.email.templates.queryOptions(),
    enabled: canManage,
  });
  const publishedCampaignTemplates = useMemo(
    () => (templatesQuery.data?.templates ?? []).filter((tpl) => tpl.kind === 'campaign' && tpl.publishedVersion !== null && !tpl.archivedAt),
    [templatesQuery.data],
  );

  const createTopic = useMutation(
    orpc.email.createTopic.mutationOptions({
      onSuccess: async () => {
        setTopicName('');
        setPreferenceText('');
        setIsDefault(false);
        setNewWelcomeTemplateId('');
        toast(t('topicAddedToast'));
        await refreshTopics();
      },
    }),
  );

  const updateTopic = useMutation(
    orpc.email.updateTopic.mutationOptions({
      onSuccess: async () => {
        toast(t('topicWelcomeSavedToast'));
        await refreshTopics();
      },
    }),
  );

  return (
    <div className="space-y-6">
      {canManage && (
        <Card padding="md">
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!topicName.trim() || !preferenceText.trim()) return;
              createTopic.mutate({
                name: topicName.trim(),
                preferenceText: preferenceText.trim(),
                isDefault,
                welcomeTemplateId: newWelcomeTemplateId || null,
                idempotencyKey: crypto.randomUUID(),
              });
            }}
          >
            <h2 className="text-sm font-medium text-muted-foreground">{t('topicAddTitle')}</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('topicName')}>
                {(control) => <Input {...control} maxLength={120} required value={topicName} onChange={(e) => setTopicName(e.target.value)} />}
              </Field>
              <Field label={t('topicPreference')}>
                {(control) => <Input {...control} maxLength={500} required value={preferenceText} onChange={(e) => setPreferenceText(e.target.value)} />}
              </Field>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={createWelcomeSelectId} className="block text-sm font-medium text-foreground">
                {t('topicWelcomeTemplate')}
              </label>
              <NativeSelect
                id={createWelcomeSelectId}
                className="w-full min-h-[44px]"
                value={newWelcomeTemplateId}
                onChange={(e) => setNewWelcomeTemplateId(e.target.value)}
                data-testid="email-topic-create-welcome-select"
              >
                <NativeSelectOption value="">{t('topicWelcomeNone')}</NativeSelectOption>
                {publishedCampaignTemplates.map((tpl) => (
                  <NativeSelectOption key={tpl.id} value={tpl.id}>
                    {tpl.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {publishedCampaignTemplates.length === 0 && !templatesQuery.isPending && (
                <p className="text-xs text-muted-foreground">{t('topicWelcomeNoPublished')}</p>
              )}
            </div>
            <label className="inline-flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
              <Checkbox checked={isDefault} onCheckedChange={(checked) => setIsDefault(checked === true)} />
              <span>{t('topicDefault')}</span>
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" className={TOUCH_BUTTON} disabled={createTopic.isPending || !topicName.trim() || !preferenceText.trim()}>
                {t('topicAdd')}
              </Button>
              {createTopic.error && <ErrorText>{errorMessage(createTopic.error)}</ErrorText>}
            </div>
          </form>
        </Card>
      )}

      {topics.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('topicsEmpty')}</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {topics.map((tp) => {
            const selectId = `topic-welcome-${tp.id}`;
            return (
              <Card key={tp.id} padding="md" className="space-y-2" data-testid="email-topic-card">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-medium text-foreground">{tp.name}</h2>
                  {tp.isDefault && <Badge variant="secondary">{t('topicDefault')}</Badge>}
                </div>
                <p className="text-sm text-muted-foreground">{tp.preferenceText}</p>
                <p className="text-xs text-subtle-foreground">{t('topicStats', { subscribed: String(tp.subscribedCount), pending: String(tp.pendingCount) })}</p>
                {canManage && tp.archivedAt === null ? (
                  <div className="space-y-1.5 pt-1">
                    <label htmlFor={selectId} className="block text-xs font-medium text-foreground">
                      {t('topicWelcomeTemplate')}
                    </label>
                    <NativeSelect
                      id={selectId}
                      className="w-full min-h-[44px]"
                      value={tp.welcomeTemplateId ?? ''}
                      disabled={updateTopic.isPending}
                      data-testid="email-topic-welcome-select"
                      onChange={(e) => {
                        const nextId = e.target.value || null;
                        if (nextId === (tp.welcomeTemplateId ?? null)) return;
                        updateTopic.mutate({
                          id: tp.id,
                          welcomeTemplateId: nextId,
                          idempotencyKey: crypto.randomUUID(),
                        });
                      }}
                    >
                      <NativeSelectOption value="">{t('topicWelcomeNone')}</NativeSelectOption>
                      {tp.welcomeTemplateId && !publishedCampaignTemplates.some((tpl) => tpl.id === tp.welcomeTemplateId) && (
                        <NativeSelectOption value={tp.welcomeTemplateId}>
                          {tp.welcomeTemplateName ?? tp.welcomeTemplateId}
                        </NativeSelectOption>
                      )}
                      {publishedCampaignTemplates.map((tpl) => (
                        <NativeSelectOption key={tpl.id} value={tpl.id}>
                          {tpl.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {!tp.welcomeTemplateId && (
                      <p className="text-xs text-muted-foreground" data-testid="email-topic-welcome-hint">
                        {t('topicWelcomeHint')}
                      </p>
                    )}
                    {updateTopic.error && updateTopic.variables?.id === tp.id && <ErrorText>{errorMessage(updateTopic.error)}</ErrorText>}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground" data-testid="email-topic-welcome-summary">
                    {tp.welcomeTemplateName ? t('topicWelcomeActive', { name: tp.welcomeTemplateName }) : t('topicWelcomeHint')}
                  </p>
                )}
              </Card>
            );
          })}
        </div>
      )}

      <EmailSignupFormsPanel canManage={canManage} topics={topics} forms={forms} />
    </div>
  );
}

export function CsvImportTab({
  topics,
  initialConsentMode = 'double_opt_in',
  initialCsvText = '',
}: {
  topics: EmailTopic[];
  initialConsentMode?: EmailImportConsentMode;
  initialCsvText?: string;
}) {
  const t = useTranslations('email.importTab');
  const tc = useTranslations('email.contacts');
  const format = useFormat();
  const activeTopics = topics.filter((tp) => tp.archivedAt === null);
  const [topicId, setTopicId] = useState(activeTopics[0]?.id ?? '');
  const [csvText, setCsvText] = useState(initialCsvText);
  const [consentMode, setConsentMode] = useState<EmailImportConsentMode>(initialConsentMode);
  const [attestedSource, setAttestedSource] = useState<'' | EmailConsentOrigin>('');
  const [attestedBasis, setAttestedBasis] = useState<'form' | 'in_person' | 'api'>('form');
  const [attestedDate, setAttestedDate] = useState(() => localDateInputValue(new Date()));
  const [attestedTime, setAttestedTime] = useState('');
  const [legalConfirmed, setLegalConfirmed] = useState(false);
  const [reviewExistingChanges, setReviewExistingChanges] = useState(false);
  const [preview, setPreview] = useState<EmailImportPreviewResult | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const fileInputId = useId();
  const topicSelectId = useId();
  const modeSelectId = useId();
  const basisSelectId = useId();
  const attestedSourceSelectId = useId();

  const targetTopicId = topicId || activeTopics[0]?.id || '';

  const previewMutation = useMutation(
    orpc.email.previewImport.mutationOptions({
      onSuccess: (data) => {
        setPreview(data);
        setLocalError(null);
      },
    }),
  );

  const commitMutation = useMutation(
    orpc.email.commitImport.mutationOptions({
      onSuccess: async (res: EmailImportCommitResult) => {
        toast(
          t('commitToast', {
            createdContacts: String(res.createdContacts),
            contactOnlyCount: String(res.contactOnlyCount),
            subscribedCount: String(res.subscribedCount),
            pendingConfirmCount: String(res.pendingConfirmCount),
            skippedSuppressed: String(res.skippedSuppressed),
          }),
        );
        setCsvText('');
        setPreview(null);
        await refreshContacts();
        await refreshTopics();
      },
    }),
  );

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setCsvText(await file.text());
    setPreview(null);
    setLocalError(null);
  };

  const requiresTopic = consentMode !== 'none';
  const parsedCsv = useMemo(() => parseEmailCsvWithMeta(csvText), [csvText]);
  const csvError = parsedCsv.unterminatedQuote
    ? t('unterminatedQuoteError')
    : parsedCsv.exceededLimit
      ? t('tooManyRowsError', { max: format.number(EMAIL_IMPORT_MAX_ROWS) })
      : null;

  const runPreview = () => {
    if (csvError) {
      setPreview(null);
      setLocalError(csvError);
      return;
    }
    const { rows } = parsedCsv;
    if (rows.length === 0 || (requiresTopic && !targetTopicId)) {
      setLocalError(t('emptyRowsError'));
      return;
    }
    setLocalError(null);
    previewMutation.mutate({ ...(targetTopicId ? { topicId: targetTopicId } : {}), rows });
  };

  const runCommit = () => {
    if (csvError) {
      setPreview(null);
      setLocalError(csvError);
      return;
    }
    const { rows } = parsedCsv;
    if (rows.length === 0 || (requiresTopic && !targetTopicId)) {
      setLocalError(t('emptyRowsError'));
      return;
    }
    const consentedAt = consentMode === 'import_attested' ? localDateStartIso(attestedDate, attestedTime) : null;
    if (consentMode === 'import_attested' && (!attestedSource || !consentedAt || !legalConfirmed)) {
      setLocalError(t('needAttestationError'));
      return;
    }
    setLocalError(null);
    commitMutation.mutate({
      ...(targetTopicId ? { topicId: targetTopicId } : {}),
      consentMode,
      rows,
      ...(consentMode === 'import_attested' && attestedSource && consentedAt
        ? {
            attestation: {
              source: attestedSource,
              basis: attestedBasis,
              consentedAt,
              legalConfirmed: true as const,
            },
          }
        : {}),
      reviewExistingChanges,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Card padding="md" className="space-y-4">
      <div>
        <h2 className="text-sm font-medium text-foreground">{t('title')}</h2>
        <p className="text-sm text-muted-foreground">{t('hint')}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label htmlFor={topicSelectId} className="block text-sm font-medium text-foreground">
            {t('topicLabel')}
          </label>
          <NativeSelect id={topicSelectId} className="w-full" disabled={!requiresTopic} value={targetTopicId} onChange={(e) => setTopicId(e.target.value)}>
            {activeTopics.map((tp) => (
              <NativeSelectOption key={tp.id} value={tp.id}>
                {tp.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <label htmlFor={modeSelectId} className="block text-sm font-medium text-foreground">
            {t('modeLabel')}
          </label>
          <NativeSelect
            id={modeSelectId}
            className="w-full"
            value={consentMode}
            onChange={(e) => setConsentMode(e.target.value as EmailImportConsentMode)}
          >
            <NativeSelectOption value="double_opt_in">{t('modeDoi')}</NativeSelectOption>
            <NativeSelectOption value="import_attested">{t('modeAttested')}</NativeSelectOption>
            <NativeSelectOption value="none">{t('modeNone')}</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>

      <div className="space-y-1.5">
        <label htmlFor={fileInputId} className="block text-sm font-medium text-foreground">
          {t('fileLabel')}
        </label>
        <input id={fileInputId} type="file" accept=".csv,text/csv" className="block min-h-[44px] w-full py-2 text-sm text-muted-foreground" onChange={(e) => void onFile(e)} />
      </div>

      <Field label={t('pasteLabel')}>
        {(control) => (
          <Textarea
            {...control}
            rows={5}
            placeholder={t('pastePlaceholder')}
            value={csvText}
            onChange={(e) => {
              setCsvText(e.target.value);
              setPreview(null);
              setLocalError(null);
            }}
          />
        )}
      </Field>

      {consentMode === 'import_attested' && (
        <div className="space-y-3 rounded-lg border border-border bg-muted/40 p-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label htmlFor={attestedSourceSelectId} className="block text-sm font-medium text-foreground">
                {t('attestedSource')}
              </label>
              <NativeSelect id={attestedSourceSelectId} className="w-full" value={attestedSource} onChange={(e) => setAttestedSource(e.target.value as '' | EmailConsentOrigin)}>
                <NativeSelectOption value="">{t('attestedOriginPlaceholder')}</NativeSelectOption>
                {EMAIL_CONSENT_ORIGINS.map((origin) => (
                  <NativeSelectOption key={origin} value={origin}>
                    {tc(`origins.${origin}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={basisSelectId} className="block text-sm font-medium text-foreground">
                {t('attestedBasis')}
              </label>
              <NativeSelect id={basisSelectId} className="w-full" value={attestedBasis} onChange={(e) => setAttestedBasis(e.target.value as 'form' | 'in_person' | 'api')}>
                <NativeSelectOption value="form">{tc('basis.form')}</NativeSelectOption>
                <NativeSelectOption value="in_person">{tc('basis.in_person')}</NativeSelectOption>
                <NativeSelectOption value="api">{tc('basis.api')}</NativeSelectOption>
              </NativeSelect>
            </div>
            <Field label={t('attestedDate')}>
              {(control) => <Input {...control} type="date" value={attestedDate} onChange={(e) => setAttestedDate(e.target.value)} />}
            </Field>
            <Field label={t('attestedTime')}>
              {(control) => <Input {...control} type="time" value={attestedTime} onChange={(e) => setAttestedTime(e.target.value)} />}
            </Field>
          </div>
          <label className="flex min-h-[44px] items-start gap-2 text-sm text-foreground cursor-pointer">
            <Checkbox className="mt-1" checked={legalConfirmed} onCheckedChange={(checked) => setLegalConfirmed(checked === true)} />
            <span>{t('attestedLegal')}</span>
          </label>
        </div>
      )}

      <label className="flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
        <Checkbox checked={reviewExistingChanges} onCheckedChange={(checked) => setReviewExistingChanges(checked === true)} />
        <span>{t('reviewExisting')}</span>
      </label>

      <div className="flex flex-wrap gap-3">
        <Button type="button" variant="outline" className={TOUCH_BUTTON} disabled={previewMutation.isPending || (requiresTopic && !targetTopicId)} onClick={runPreview}>
          {t('previewButton')}
        </Button>
        <Button type="button" className={TOUCH_BUTTON} disabled={commitMutation.isPending || (requiresTopic && !targetTopicId)} onClick={runCommit}>
          {t('commitButton')}
        </Button>
      </div>

      {(csvError ?? localError) && <ErrorText>{csvError ?? localError}</ErrorText>}
      {previewMutation.error && <ErrorText>{errorMessage(previewMutation.error)}</ErrorText>}
      {commitMutation.error && <ErrorText>{errorMessage(commitMutation.error)}</ErrorText>}

      {preview && (
        <div className="space-y-2 border-t border-border pt-3">
          <p className="text-sm font-medium text-foreground">
            {t('previewSummary', {
              total: String(preview.total),
              newCount: String(preview.newCount),
              existingContactCount: String(preview.existingContactCount),
              existingPartyCount: String(preview.existingPartyCount),
              duplicateInFileCount: String(preview.duplicateInFileCount),
              suppressedCount: String(preview.suppressedCount),
              invalidCount: String(preview.invalidCount),
            })}
          </p>
          <Table container={{ className: 'max-h-64 overflow-y-auto' }} className="text-xs">
            <TableCaption className="sr-only">{t('previewCaption')}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('colRow')}</TableHead>
                <TableHead scope="col">{t('colEmail')}</TableHead>
                <TableHead scope="col">{t('colName')}</TableHead>
                <TableHead scope="col">{t('colStatus')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {preview.rows.slice(0, 50).map((row) => (
                <TableRow key={row.rowNumber}>
                  <TableCell className="text-xs text-muted-foreground">#{row.rowNumber}</TableCell>
                  <TableCell className="font-mono text-xs">{row.email}</TableCell>
                  <TableCell className="text-xs">{row.name ?? '-'}</TableCell>
                  <TableCell className="text-xs">{t(`rowStatus.${row.status}`)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </Card>
  );
}

export interface EmailQuickStartBannerProps {
  canManage: boolean;
  hasVerifiedDomain: boolean;
  hasContactsOrForm: boolean;
  hasCampaign: boolean;
  activeTab: EmailTab;
  onSelectTab: (tab: EmailTab) => void;
}

export function EmailQuickStartBanner({
  canManage,
  hasVerifiedDomain,
  hasContactsOrForm,
  hasCampaign,
  activeTab,
  onSelectTab,
}: EmailQuickStartBannerProps) {
  const t = useTranslations('email.quickStart');
  const completedCount = (hasVerifiedDomain ? 1 : 0) + (hasContactsOrForm ? 1 : 0) + (hasCampaign ? 1 : 0);

  return (
    <Card padding="sm" className="border-border bg-muted/30" data-testid="email-quick-start-banner" role="region" aria-label={t('title')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h2 className="text-sm font-medium text-foreground">{t('title')}</h2>
          <InfoPopover label={t('complianceHelpLabel')} title={t('complianceHelpTitle')}>
            <p>{t('complianceHelp')}</p>
          </InfoPopover>
        </div>
        <Badge variant="outline" className="tabular-nums">
          {t('progress', { done: String(completedCount) })}
        </Badge>
      </div>
      <ol className="mt-3 grid gap-2.5 sm:grid-cols-3">
        <li>
          <article className="flex h-full flex-col justify-between gap-2 rounded-md border border-border bg-background p-3">
            <header className="flex items-start gap-2">
              <span
                aria-hidden="true"
                className={`mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums ${
                  hasVerifiedDomain ? 'bg-secondary text-secondary-foreground' : 'bg-primary text-primary-foreground'
                }`}
              >
                1
              </span>
              <p className="min-w-0 flex-1 text-sm font-medium text-foreground">{t('stepDomain')}</p>
              {hasVerifiedDomain && <Badge variant="secondary">{t('done')}</Badge>}
            </header>
            <footer className="flex flex-wrap items-center gap-2">
              {canManage ? (
                <Button
                  type="button"
                  size="sm"
                  variant={hasVerifiedDomain || activeTab === 'domains' ? 'ghost' : 'outline'}
                  className={TOUCH_BUTTON}
                  data-testid="email-quickstart-domain"
                  onClick={() => onSelectTab('domains')}
                >
                  {t('actionDomain')}
                </Button>
              ) : (
                <span className="text-xs text-muted-foreground">{t('adminOnly')}</span>
              )}
            </footer>
          </article>
        </li>

        <li>
          <article className="flex h-full flex-col justify-between gap-2 rounded-md border border-border bg-background p-3">
            <header className="flex items-start gap-2">
              <span
                aria-hidden="true"
                className={`mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums ${
                  hasContactsOrForm ? 'bg-secondary text-secondary-foreground' : 'bg-primary text-primary-foreground'
                }`}
              >
                2
              </span>
              <p className="min-w-0 flex-1 text-sm font-medium text-foreground">{t('stepAudience')}</p>
              {hasContactsOrForm && <Badge variant="secondary">{t('done')}</Badge>}
            </header>
            <footer className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={hasContactsOrForm || activeTab === 'topics' ? 'ghost' : 'outline'}
                className={TOUCH_BUTTON}
                data-testid="email-quickstart-form"
                onClick={() => onSelectTab('topics')}
              >
                {t('actionForm')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={TOUCH_BUTTON}
                data-testid="email-quickstart-import"
                onClick={() => onSelectTab('import')}
              >
                {t('actionImport')}
              </Button>
            </footer>
          </article>
        </li>

        <li>
          <article className="flex h-full flex-col justify-between gap-2 rounded-md border border-border bg-background p-3">
            <header className="flex items-start gap-2">
              <span
                aria-hidden="true"
                className={`mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums ${
                  hasCampaign ? 'bg-secondary text-secondary-foreground' : 'bg-primary text-primary-foreground'
                }`}
              >
                3
              </span>
              <p className="min-w-0 flex-1 text-sm font-medium text-foreground">{t('stepCampaign')}</p>
              {hasCampaign && <Badge variant="secondary">{t('done')}</Badge>}
            </header>
            <footer className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={hasCampaign || activeTab === 'campaigns' ? 'ghost' : 'outline'}
                className={TOUCH_BUTTON}
                data-testid="email-quickstart-campaign"
                onClick={() => onSelectTab('campaigns')}
              >
                {t('actionCampaign')}
              </Button>
            </footer>
          </article>
        </li>
      </ol>
    </Card>
  );
}

const EMAIL_CAMPAIGNS_GROUP: readonly EmailTab[] = ['campaigns', 'sequences', 'journeys'];
const EMAIL_AUDIENCES_GROUP: readonly EmailTab[] = ['audiences', 'contacts', 'import'];

export function EmailPage() {
  const t = useTranslations('email');
  const tNav = useTranslations('nav');
  const navigate = useNavigate();
  const { slug } = useParams({ strict: false });
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const search = parseEmailSearch(rawSearch);
  const tab: EmailTab = search.tab ?? DEFAULT_EMAIL_TAB;
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const canManage = role === 'owner' || role === 'admin';
  const canUseEmail = role === 'owner' || role === 'admin' || role === 'member';
  const [watchUntil, setWatchUntil] = useState(0);
  const [pendingCampaignSeed, setPendingCampaignSeed] = useState<(EmailTemplateSeed & { key: string }) | null>(null);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  useEffect(() => {
    setPendingCampaignSeed(null);
  }, [slug]);
  const orgDetail = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: canUseEmail,
  });
  const orgLocalizationPack =
    orgDetail.data && orgDetail.data.slug === slug ? orgDetail.data.localizationPack : undefined;

  const setTab = (next: EmailTab) => {
    if (next === tab) return;
    if (typeof slug === 'string' && slug.length > 0) {
      void navigate({ to: '/$slug/email', params: { slug }, search: { tab: next } });
    }
  };

  const topicsQuery = useQuery({
    ...orpc.email.topics.queryOptions(),
    enabled: canUseEmail,
  });
  const formsQuery = useQuery({
    ...orpc.email.signupForms.queryOptions(),
    enabled: canUseEmail,
  });
  const campaignsSummary = useQuery({
    ...orpc.email.campaigns.queryOptions({ input: {} }),
    enabled: canUseEmail,
  });
  const domains = useQuery({
    ...orpc.email.domains.queryOptions(),
    enabled: canManage,
    refetchInterval: (query) =>
      tab === 'domains' && (query.state.data?.domains.some((d) => d.checkedAt === null) || Date.now() < watchUntil) ? POLL_MS : false,
  });

  if (!me.data) return <CardSkeleton />;
  if (!canUseEmail) {
    return (
      <div className="space-y-6">
        <PageHeader title={t('title')} subtitle={t('subtitle')} />
        <p className="text-sm text-muted-foreground" role="status">
          {t('membersOnly')}
        </p>
      </div>
    );
  }

  const topics = topicsQuery.data?.topics ?? [];
  const forms = formsQuery.data?.forms ?? [];
  const hasVerifiedDomain = canManage ? Boolean(domains.data?.domains.some((d) => d.status === 'verified')) : false;
  const hasContactsOrForm = forms.length > 0 || topics.some((tp) => tp.subscribedCount > 0 || tp.pendingCount > 0);
  const hasCampaign = (campaignsSummary.data?.campaigns.length ?? 0) > 0;
  const quickStartReady =
    campaignsSummary.data !== undefined &&
    topicsQuery.data !== undefined &&
    formsQuery.data !== undefined &&
    (!canManage || domains.data !== undefined);
  const showQuickStart = quickStartReady && ((canManage && !hasVerifiedDomain) || !hasCampaign);

  const sectionHeader = (() => {
    switch (tab) {
      case 'campaigns':
      case 'sequences':
      case 'journeys':
        return {
          title: tNav('engageSidebar.emailCampaigns'),
          subtitle:
            tab === 'journeys'
              ? t('journeys.subtitle')
              : tab === 'sequences'
                ? t('sequences.subtitle')
                : t('campaigns.subtitle'),
        };
      case 'audiences':
      case 'contacts':
      case 'import':
        return {
          title: tNav('engageSidebar.emailAudiences'),
          subtitle: t('audiences.subtitle'),
        };
      case 'templates':
        return {
          title: tNav('engageSidebar.emailTemplates'),
          subtitle: t('templates.subtitle'),
        };
      case 'topics':
        return {
          title: tNav('engageSidebar.emailTopics'),
          subtitle: t('topicsTab.formsSectionTitle'),
        };
      case 'domains':
        return {
          title: tNav('engageSidebar.emailDomains'),
          subtitle: t('domainHint'),
        };
      case 'messages':
        return {
          title: tNav('engageSidebar.emailMessages'),
          subtitle: t('messages.subtitle'),
        };
      case 'api':
        return {
          title: tNav('engageSidebar.emailApi'),
          subtitle: t('apiUsage.subtitle'),
        };
    }
  })();

  const isCampaignsGroup = EMAIL_CAMPAIGNS_GROUP.includes(tab);
  const isAudiencesGroup = EMAIL_AUDIENCES_GROUP.includes(tab);
  const isTechnicalSetupTab = tab === 'domains' || tab === 'messages' || tab === 'api';
  const memberRole = role === 'owner' || role === 'admin' ? role : 'member';
  const topTabs: Array<{ key: EmailTab; label: string; active: boolean }> = [
    { key: 'campaigns', label: tNav('engageSidebar.emailCampaigns'), active: isCampaignsGroup },
    { key: 'audiences', label: tNav('engageSidebar.emailAudiences'), active: isAudiencesGroup },
    ...(canManage ? [{ key: 'templates' as const, label: tNav('engageSidebar.emailTemplates'), active: tab === 'templates' }] : []),
    { key: 'topics', label: tNav('engageSidebar.emailTopics'), active: tab === 'topics' },
  ];

  return (
    <div className="space-y-6">
      <nav
        aria-label={tNav('appSettings.emailTopTabsLabel')}
        data-testid="email-top-tabs"
        className="-mx-4 border-b border-border bg-background px-4 md:-mx-6 md:px-6 print:hidden"
      >
        <div className="scroll-fade-x flex items-center gap-1 overflow-x-auto">
          {topTabs.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => setTab(item.key)}
              data-testid={`email-top-tab-${item.key}`}
              data-active={item.active ? 'true' : undefined}
              aria-current={item.active ? 'page' : undefined}
              className={
                item.active
                  ? 'inline-flex min-h-11 shrink-0 items-center whitespace-nowrap border-b-2 border-primary px-3 text-sm font-medium text-foreground transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 md:min-h-9'
                  : 'inline-flex min-h-11 shrink-0 items-center whitespace-nowrap border-b-2 border-transparent px-3 text-sm text-muted-foreground transition-colors hover:text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 md:min-h-9'
              }
            >
              {item.label}
            </button>
          ))}
          {isTechnicalSetupTab && (
            <span
              data-testid={`email-setup-indicator-${tab}`}
              aria-current="page"
              className="ml-auto inline-flex min-h-11 shrink-0 items-center whitespace-nowrap border-b-2 border-primary px-3 text-sm font-medium text-foreground md:min-h-9"
            >
              {sectionHeader.title}
            </span>
          )}
        </div>
      </nav>
      <PageHeader title={sectionHeader.title} subtitle={sectionHeader.subtitle} />
      {showQuickStart && (
        <EmailQuickStartBanner
          canManage={canManage}
          hasVerifiedDomain={hasVerifiedDomain}
          hasContactsOrForm={hasContactsOrForm}
          hasCampaign={hasCampaign}
          activeTab={tab}
          onSelectTab={setTab}
        />
      )}

      {isCampaignsGroup ? (
        <Tabs value={tab} onValueChange={(value) => setTab(value as EmailTab)} className="gap-5">
          <div className="scroll-fade-x overflow-x-auto border-b border-border [scroll-padding-inline:0.75rem]">
            <TabsList
              variant="line"
              aria-label={tNav('engageSidebar.emailCampaigns')}
              className="flex-nowrap justify-start snap-x snap-proximity group-data-horizontal/tabs:h-auto"
            >
              {EMAIL_CAMPAIGNS_GROUP.map((key) => (
                <TabsTrigger key={key} value={key} className="min-h-11 shrink-0 snap-start md:min-h-9">
                  {t(`tabs.${key}`)}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <TabsContent value="campaigns" keepMounted>
            <EmailCampaignsPanel
              topics={topics}
              role={memberRole}
              active={tab === 'campaigns'}
              orgSlug={slug}
              localizationPack={orgLocalizationPack}
              initialTemplateSeed={pendingCampaignSeed}
              onTemplateSeedConsumed={() => setPendingCampaignSeed(null)}
            />
          </TabsContent>
          <TabsContent value="sequences" keepMounted>
            <EmailSequencesPanel topics={topics} role={memberRole} active={tab === 'sequences'} localizationPack={orgLocalizationPack} />
          </TabsContent>
          <TabsContent value="journeys" keepMounted>
            <JourneyBuilderPanel topics={topics} role={memberRole} active={tab === 'journeys'} localizationPack={orgLocalizationPack} />
          </TabsContent>
        </Tabs>
      ) : isAudiencesGroup ? (
        <Tabs value={tab} onValueChange={(value) => setTab(value as EmailTab)} className="gap-5">
          <div className="scroll-fade-x overflow-x-auto border-b border-border [scroll-padding-inline:0.75rem]">
            <TabsList
              variant="line"
              aria-label={tNav('engageSidebar.emailAudiences')}
              className="flex-nowrap justify-start snap-x snap-proximity group-data-horizontal/tabs:h-auto"
            >
              {EMAIL_AUDIENCES_GROUP.map((key) => (
                <TabsTrigger key={key} value={key} className="min-h-11 shrink-0 snap-start md:min-h-9">
                  {t(`tabs.${key}`)}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <TabsContent value="audiences" keepMounted>
            <EmailAudiencesPanel topics={topics} active={tab === 'audiences'} />
          </TabsContent>
          <TabsContent value="contacts">
            <ContactsTab topics={topics} orgSlug={slug} />
          </TabsContent>
          <TabsContent value="import">
            <CsvImportTab topics={topics} />
          </TabsContent>
        </Tabs>
      ) : tab === 'topics' ? (
        <TopicsFormsTab canManage={canManage} topics={topics} forms={forms} />
      ) : tab === 'templates' ? (
        !canManage ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t('managersOnly')}
          </p>
        ) : (
          <EmailTemplatesPanel
            key={slug ?? 'no-org'}
            localizationPack={orgLocalizationPack}
            onCreateCampaignFromTemplate={(seed) => {
              if (activeSlugRef.current !== slug) return;
              setPendingCampaignSeed({ ...seed, key: crypto.randomUUID() });
              setTab('campaigns');
            }}
          />
        )
      ) : tab === 'messages' ? (
        !canManage ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t('managersOnly')}
          </p>
        ) : (
          <EmailMessagesPanel />
        )
      ) : tab === 'api' ? (
        !canManage ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t('managersOnly')}
          </p>
        ) : (
          <EmailApiUsagePanel orgSlug={slug} />
        )
      ) : !canManage ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t('managersOnly')}
        </p>
      ) : (
        <div className="space-y-6">
          <EmailDeliverabilityHealthCard />
          <EmailProviderSettingsCard onProviderChanged={() => setWatchUntil(Date.now() + WATCH_MS)} />
          <EmailSuppressionsCard />
          <Card padding="md">
            <AddDomain />
          </Card>
          {domains.isError ? (
            <ErrorText>{t('loadError')}</ErrorText>
          ) : !domains.data ? (
            <CardSkeleton />
          ) : domains.data.domains.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
          ) : (
            <div className="space-y-4">
              {domains.data.domains.map((domain) => (
                <DomainCard key={domain.id} domain={domain} onChecked={() => setWatchUntil(Date.now() + WATCH_MS)} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
