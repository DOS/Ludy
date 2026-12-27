// SPDX-License-Identifier: AGPL-3.0-only
// Reusable Apollo-style 6-tab right-hand workspace for CRM Contact Detail (#10565) and Company Detail (#10566).
// Combines manual activity logs, record notes, email vs non-email Inbox conversations, linked meetings, deals,
// quotes, customer-safe projects delivery strip, and party audit timeline. Zero coworker Q&A chat buttons.
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import type { Contact, CrmActivityKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { AiWrittenBadge } from './ai-written-badge.tsx';
import { ContactDeals } from './contact-deals.tsx';
import { DealActivityTimeline } from './deal-activity-timeline.tsx';
import { LinkedMeetings, meetingsInstalled } from './linked-meetings.tsx';
import { RecordNotesPanel, notesInstalled } from './notes-panel.tsx';
import { ContactProjectsStrip } from './projects/contact-projects-strip.tsx';
import { RepMailboxTimeline } from './rep-mailbox-timeline.tsx';
import { Empty, LoadError, MoneyText, RowsSkeleton } from './ui.tsx';
import { normalizeOrgCurrency, useFormat, useLocaleSetting, useOrgCurrency } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { isModuleDeployed } from '../lib/cross-app-modules.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PARTY_DETAIL_TABS = ['all', 'tasks', 'notes', 'email', 'calls', 'deals'] as const;
export type PartyDetailTab = (typeof PARTY_DETAIL_TABS)[number];

const PARTY_DETAIL_TAB_SET: ReadonlySet<string> = new Set(PARTY_DETAIL_TABS);

export function isPartyDetailTab(value: unknown): value is PartyDetailTab {
  return typeof value === 'string' && PARTY_DETAIL_TAB_SET.has(value);
}

type ConversationChannelFilter = 'all' | 'email' | 'non_email';

// The conversations linked to this contact (#2333, #10565): the channel, kind, status and last message time,
// with a link to the Inbox thread. Message bodies stay in the Inbox and are never read or copied here.
function ContactConversations({
  partyId,
  filter = 'all',
  title,
  emptyText,
  testId = 'contact-conversations',
}: {
  partyId: string;
  filter?: ConversationChannelFilter | undefined;
  title?: string | undefined;
  emptyText?: string | undefined;
  testId?: string | undefined;
}) {
  const t = useTranslations('contacts');
  const tc = useTranslations('conversations');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const conversations = useQuery(orpc.crm.contacts.conversations.queryOptions({ input: { partyId } }));

  const items = (conversations.data ?? []).filter((c) => {
    if (filter === 'email') return c.kind === 'email';
    if (filter === 'non_email') return c.kind !== 'email';
    return true;
  });

  return (
    <div data-testid={testId}>
      <p className="mb-2 text-sm font-medium text-muted-foreground">{title ?? t('conversations.title')}</p>
      {conversations.isLoading ? (
        <RowsSkeleton rows={2} />
      ) : conversations.error ? (
        <LoadError error={conversations.error} refetch={conversations.refetch} isFetching={conversations.isFetching} />
      ) : items.length === 0 ? (
        <Empty compact title={emptyText ?? t('conversations.empty')} />
      ) : (
        <ul className="space-y-1.5 text-sm">
          {items.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Link
                to="/$slug/social/inbox"
                params={{ slug }}
                search={{ c: c.id }}
                className={`inline-flex items-center font-medium text-link underline ${PHONE_TARGET}`}
              >
                {c.channel.displayName}
              </Link>
              <span className="text-xs text-muted-foreground">{tc(`kind.${c.kind}`)}</span>
              <Badge variant="outline">{tc(`status.${c.status}`)}</Badge>
              {c.lastMessageAt && (
                <time dateTime={c.lastMessageAt} className="text-xs text-subtle-foreground">
                  {f.dateTime(c.lastMessageAt)}
                </time>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// A contact's own audit timeline: what happened to it, in fixed words.
function ContactTimeline({ partyId }: { partyId: string }) {
  const t = useTranslations('contacts');
  const f = useFormat();
  const timeline = useQuery(orpc.parties.timeline.queryOptions({ input: { partyId } }));
  return (
    <div data-testid="contact-timeline">
      <p className="mb-2 text-sm font-medium text-muted-foreground">{t('timeline')}</p>
      {timeline.isLoading ? (
        <RowsSkeleton rows={3} />
      ) : timeline.error ? (
        <LoadError error={timeline.error} refetch={timeline.refetch} isFetching={timeline.isFetching} />
      ) : (timeline.data?.items.length ?? 0) === 0 ? (
        <Empty compact title={t('timelineEmpty')} />
      ) : (
        <ol className="space-y-1.5 text-sm">
          {timeline.data?.items.map((e) => (
            <li key={e.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <time dateTime={e.at} className="text-xs text-subtle-foreground">
                {f.dateTime(e.at)}
              </time>
              <span className="text-foreground">{e.summary}</span>
              {e.actorName && <span className="text-xs text-subtle-foreground">{e.actorName}</span>}
              <AiWrittenBadge actorOrigin={e.actorOrigin} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function quoteStatusVariant(status: string, expired: boolean): 'secondary' | 'outline' | 'success' | 'destructive' | 'warning' {
  if (expired) return 'warning';
  if (status === 'accepted') return 'success';
  if (status === 'declined' || status === 'cancelled') return 'destructive';
  if (status === 'sent') return 'secondary';
  return 'outline';
}

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

function resolveQuoteCurrency(quoteCurrency: string | null | undefined, orgCurrency: string): string {
  const trimmed = quoteCurrency?.trim().toUpperCase();
  if (trimmed && ISO_CURRENCY_RE.test(trimmed)) return trimmed;
  return normalizeOrgCurrency(orgCurrency);
}

// Quotes linked to this party via existing orpc.crm.quotes.list({ partyId }) (#10565).
function ContactQuotes({ partyId, slug }: { partyId: string; slug: string }) {
  const t = useTranslations('contacts.quotes');
  const tq = useTranslations('quotes');
  const { locale } = useLocaleSetting();
  const orgCurrency = useOrgCurrency();
  const quotes = useQuery(orpc.crm.quotes.list.queryOptions({ input: { partyId, limit: 50 } }));
  const items = quotes.data?.items ?? [];

  return (
    <div data-testid="contact-quotes">
      <p className="mb-2 text-sm font-medium text-muted-foreground">{t('title')}</p>
      {quotes.isLoading ? (
        <RowsSkeleton rows={2} />
      ) : quotes.error ? (
        <LoadError error={quotes.error} refetch={quotes.refetch} isFetching={quotes.isFetching} />
      ) : items.length === 0 ? (
        <Empty compact title={t('empty')} />
      ) : (
        <ul className="space-y-2 text-sm">
          {items.map((q) => (
            <li key={q.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md border border-border px-3 py-2" data-testid="contact-quote-item">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <Link
                  to="/$slug/deals/$dealId"
                  params={{ slug, dealId: q.dealId }}
                  search={{ tab: 'quotes', quote: q.id }}
                  className={`inline-flex items-center font-medium text-foreground underline-offset-4 hover:underline ${PHONE_TARGET}`}
                  data-testid="contact-quote-open"
                >
                  {q.number ? t('numberRev', { number: q.number, revision: String(q.revision) }) : t('draftRev', { revision: String(q.revision) })}
                </Link>
                <Badge variant={quoteStatusVariant(q.status, q.expired)}>
                  {q.expired ? tq('status.expired') : tq(`status.${q.status}`)}
                </Badge>
                <AiWrittenBadge actorOrigin={q.actorOrigin} tainted={q.tainted} />
                <span className="truncate text-xs text-muted-foreground">{q.dealTitle}</span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <MoneyText className="font-medium text-foreground">{formatMoney(q.total, locale, resolveQuoteCurrency(q.currency, orgCurrency))}</MoneyText>
                <span className="text-xs text-subtle-foreground">
                  {t('validUntil', { date: formatDate(q.validUntil, locale) })}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface PartyDetailWorkspaceProps {
  contact: Contact;
  slug: string;
  canEdit: boolean;
  tab: PartyDetailTab;
  onTabChange: (next: PartyDetailTab) => void;
  composerRequest?: { kind: CrmActivityKind; seq: number } | null | undefined;
  extraDealsSection?: ReactNode;
  tabsLabel?: string | undefined;
}

export function PartyDetailWorkspace({
  contact,
  slug,
  canEdit,
  tab,
  onTabChange,
  composerRequest,
  extraDealsSection,
  tabsLabel,
}: PartyDetailWorkspaceProps) {
  const t = useTranslations('contacts.workspace');
  const tn = useTranslations('notes');
  // Lazily mount each tab on first visit and keep it mounted via `keepMounted` (#10566) so switching tabs preserves
  // unsaved note/call drafts without firing all 6 tabs' queries on initial load.
  const [mountedState, setMountedState] = useState<{ partyId: string; tabs: readonly PartyDetailTab[] }>(() => ({
    partyId: contact.id,
    tabs: [tab],
  }));

  useEffect(() => {
    setMountedState((prev) => {
      if (prev.partyId !== contact.id) {
        return { partyId: contact.id, tabs: [tab] };
      }
      if (prev.tabs.includes(tab)) return prev;
      return { partyId: prev.partyId, tabs: [...prev.tabs, tab] };
    });
  }, [contact.id, tab]);

  const isTabMounted = (name: PartyDetailTab): boolean =>
    tab === name || (mountedState.partyId === contact.id && mountedState.tabs.includes(name));
  const resolvedTabsLabel = tabsLabel ?? (contact.kind === 'organization' ? t('companyTabsLabel') : t('tabsLabel'));

  return (
    <div className="min-w-0 flex-1 space-y-4" data-testid="party-detail-workspace">
      <Tabs
        value={tab}
        onValueChange={(value) => {
          if (isPartyDetailTab(value)) onTabChange(value);
        }}
      >
        <TabsList aria-label={resolvedTabsLabel} className="scroll-fade-x w-full justify-start overflow-x-auto">
          <TabsTrigger value="all" className={PHONE_TARGET} data-testid="party-tab-all">
            {t('tabs.all')}
          </TabsTrigger>
          <TabsTrigger value="tasks" className={PHONE_TARGET} data-testid="party-tab-tasks">
            {t('tabs.tasks')}
          </TabsTrigger>
          <TabsTrigger value="notes" className={PHONE_TARGET} data-testid="party-tab-notes">
            {t('tabs.notes')}
          </TabsTrigger>
          <TabsTrigger value="email" className={PHONE_TARGET} data-testid="party-tab-email">
            {t('tabs.email')}
          </TabsTrigger>
          <TabsTrigger value="calls" className={PHONE_TARGET} data-testid="party-tab-calls">
            {t('tabs.calls')}
          </TabsTrigger>
          <TabsTrigger value="deals" className={PHONE_TARGET} data-testid="party-tab-deals">
            {t('tabs.deals')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="all" keepMounted className="space-y-4 pt-4">
          {isTabMounted('all') && (
            <>
              <Card className="p-4">
                <DealActivityTimeline
                  key={`party-all-activity-${contact.id}`}
                  mode="party"
                  partyId={contact.id}
                  partyName={contact.name}
                  canEdit={canEdit}
                  composerRequest={tab === 'all' ? composerRequest : null}
                />
              </Card>
              <Card className="p-4">
                <ContactTimeline partyId={contact.id} />
              </Card>
            </>
          )}
        </TabsContent>

        <TabsContent value="tasks" keepMounted className="space-y-4 pt-4">
          {isTabMounted('tasks') && (
            <>
              <Card className="p-4">
                <DealActivityTimeline
                  key={`party-tasks-activity-${contact.id}`}
                  mode="party"
                  partyId={contact.id}
                  partyName={contact.name}
                  canEdit={canEdit}
                  filterMode="tasks"
                  hideFilters
                />
              </Card>
              {isModuleDeployed('projects') && (
                <Card className="p-4">
                  <ContactProjectsStrip
                    key={`projects-tasks:${slug}:${contact.id}`}
                    partyId={contact.id}
                    slug={slug}
                    canWrite={canEdit}
                  />
                </Card>
              )}
            </>
          )}
        </TabsContent>

        <TabsContent value="notes" keepMounted className="space-y-4 pt-4">
          {isTabMounted('notes') && (
            <>
              <Card className="p-4">
                <DealActivityTimeline
                  key={`party-notes-activity-${contact.id}`}
                  mode="party"
                  partyId={contact.id}
                  partyName={contact.name}
                  canEdit={canEdit}
                  filterMode="note"
                  hideFilters
                  composerRequest={tab === 'notes' ? composerRequest : null}
                />
              </Card>
              {notesInstalled() && (
                <Card className="p-4">
                  <RecordNotesPanel
                    key={`notes-panel-${contact.id}`}
                    slug={slug}
                    target={{ targetType: 'kernel.party', targetId: contact.id }}
                    headingId={`notes-${contact.id}`}
                    label={tn('panel.toggleOf', { name: contact.name })}
                  />
                </Card>
              )}
            </>
          )}
        </TabsContent>

        <TabsContent value="email" keepMounted className="space-y-4 pt-4">
          {isTabMounted('email') && (
            <>
              <Card className="p-4">
                <RepMailboxTimeline
                  key={`rep-mailbox-contact-${contact.id}`}
                  mode="contact"
                  contactId={contact.id}
                  contactEmail={contact.email ?? null}
                  canEdit={canEdit}
                />
              </Card>
              <Card className="space-y-3 p-4">
                {contact.email && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                    <span className="break-all text-sm text-muted-foreground">{contact.email}</span>
                    <a
                      href={`mailto:${contact.email}`}
                      className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                      data-testid="party-email-compose-link"
                    >
                      {t('composeEmail')}
                    </a>
                  </div>
                )}
                <ContactConversations
                  partyId={contact.id}
                  filter="email"
                  title={t('emailThreadsTitle')}
                  emptyText={t('emailEmpty')}
                  testId="contact-email-conversations"
                />
              </Card>
            </>
          )}
        </TabsContent>

        <TabsContent value="calls" keepMounted className="space-y-4 pt-4">
          {isTabMounted('calls') && (
            <>
              <Card className="p-4">
                <DealActivityTimeline
                  key={`party-calls-activity-${contact.id}`}
                  mode="party"
                  partyId={contact.id}
                  partyName={contact.name}
                  canEdit={canEdit}
                  filterMode="call"
                  hideFilters
                  composerRequest={tab === 'calls' ? composerRequest : null}
                />
              </Card>
              <Card className="p-4">
                <ContactConversations
                  partyId={contact.id}
                  filter="non_email"
                  title={t('otherConversationsTitle')}
                  emptyText={t('otherConversationsEmpty')}
                  testId="contact-conversations"
                />
              </Card>
              {meetingsInstalled() && (
                <Card className="p-4">
                  <LinkedMeetings kind="party" targetId={contact.id} />
                </Card>
              )}
            </>
          )}
        </TabsContent>

        <TabsContent value="deals" keepMounted className="space-y-4 pt-4">
          {isTabMounted('deals') && (
            <>
              <Card className="p-4">
                <ContactDeals key={`deals-panel-${contact.id}`} contact={contact} canEdit={canEdit} />
              </Card>
              <Card className="p-4">
                <ContactQuotes partyId={contact.id} slug={slug} />
              </Card>
              {isModuleDeployed('projects') && (
                <Card className="p-4">
                  <ContactProjectsStrip
                    key={`projects-deals:${slug}:${contact.id}`}
                    partyId={contact.id}
                    slug={slug}
                    canWrite={canEdit}
                  />
                </Card>
              )}
              {extraDealsSection}
            </>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
