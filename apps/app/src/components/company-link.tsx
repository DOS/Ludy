// SPDX-License-Identifier: AGPL-3.0-only
// The company a person works at (#2438, CRM-Q5), set, changed and cleared from either side with one command (kernel.party.set_company):
// a person's panel shows the company and a picker to link or change it; a company's panel lists its people, each with a way to remove
// them, and a picker to add one. The pickers search the same list the screens show (search without Vietnamese marks, through the phone
// key), by kind; the server decides every rule (a person works at one company, never a merged one) and its reason shows here.
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { CONTACT_PAGE_MAX, type Contact, type FilterAst } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { CompanyAvatar } from './company-avatar.tsx';
import { ErrorText } from './ui.tsx';
import { refreshParties } from './party-edit.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useDebounced } from '../lib/use-debounced.ts';

// The most results a picker shows: a person types more to narrow them.
const PICK_LIMIT = 8;
const SEARCH_PAUSE_MS = 300;
// The people a company's panel loads at a time; the button under them loads the next page while there is one.
const PEOPLE_LIMIT = 50;

// The picker unmounts when it closes, so focus would fall to the page: it goes back to the button that opened it.
function useFocusBackOnClose(open: boolean) {
  const trigger = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) trigger.current?.focus();
    wasOpen.current = open;
  }, [open]);
  return trigger;
}

// A search over the parties of one kind: the people (not the ones the company already has) or the companies. `reserve` is how many results `exclude` may take
// away: that many more are asked for, so a full set of people who already work at the company does not read as "no match". `busy`: a link is being saved, and a
// second click would send the same version again.
function PartyPicker({
  kind,
  label,
  exclude,
  reserve = 0,
  busy = false,
  onPick,
  onCancel,
}: {
  kind: 'person' | 'organization';
  label: string;
  exclude?: (c: Contact) => boolean;
  reserve?: number;
  busy?: boolean;
  onPick: (c: Contact) => void;
  onCancel: () => void;
}) {
  const t = useTranslations('contacts.company');
  const [text, setText] = useState('');
  const term = useDebounced(text.trim(), SEARCH_PAUSE_MS);
  const filters: FilterAst = { v: 1, all: [{ field: 'kind', op: 'is', value: kind }, ...(term ? [{ field: 'search', op: 'contains' as const, value: term }] : [])] };
  const found = useQuery(orpc.crm.contacts.list.queryOptions({ input: { filters, limit: Math.min(PICK_LIMIT + reserve, CONTACT_PAGE_MAX) } }));
  const items = (found.data?.items ?? []).filter((c) => !exclude?.(c)).slice(0, PICK_LIMIT);
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input type="search" aria-label={label} placeholder={label} maxLength={100} value={text} onChange={(e) => setText(e.target.value)} className="max-w-sm" autoFocus />
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t('cancel')}
        </Button>
      </div>
      {/* The results change as the person types: a polite live region lets a screen reader hear them (or that there are none). */}
      <div aria-live="polite">
        {found.error ? (
          <ErrorText>{errorMessage(found.error)}</ErrorText>
        ) : found.isPending ? null : items.length === 0 ? (
          <p className="text-sm text-subtle-foreground">{t('noMatch')}</p>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {items.map((c) => (
              <li key={c.id}>
                <Button type="button" variant="outline" size="sm" disabled={busy} aria-label={t('pick', { name: c.name })} onClick={() => onPick(c)}>
                  {c.name}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

const SUGGESTIONS_STALE_MS = 5 * 60_000;

// The companies the sales coworker thinks a person works at (#2438, PR 3): a tax code the person wrote, the same email domain, then names that carry the word of
// their email domain, ordered by the model when it is on. They are suggestions, shown only while the person has no company; nothing is linked until a person
// clicks. With the model off, spent or failing the companies still come, in their own order, with no error.
function CompanySuggestions({ person }: { person: Contact }) {
  const t = useTranslations('contacts.company');
  const found = useQuery({
    // Under the contacts' own key, so a link, an import or an edit anywhere refreshes it (refreshParties).
    queryKey: [...orpc.crm.contacts.key(), 'company-suggestions', person.id, person.version],
    queryFn: () => client.crm.contacts.companySuggestions({ partyId: person.id }),
    // An answer that is not one yet (busy) is asked again soon, a few times.
    staleTime: (query) => (query.state.data?.ai === 'busy' ? 0 : SUGGESTIONS_STALE_MS),
    refetchInterval: (query) => (query.state.data?.ai === 'busy' && query.state.dataUpdateCount < 6 ? 4_000 : false),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const link = useMutation(orpc.parties.setCompany.mutationOptions({ onSuccess: () => refreshParties() }));
  const candidates = found.data?.candidates ?? [];
  if (candidates.length === 0) return null;
  return (
    <div className="space-y-1" data-testid="company-suggestions">
      <h3 className="text-sm font-semibold text-foreground">{t('suggested')}</h3>
      <ul className="divide-y divide-border rounded-md border border-border">
        {candidates.map((c) => (
          <li key={c.partyId} className="flex items-center justify-between gap-2 px-2 py-1.5">
            <span className="flex min-w-0 items-center gap-2">
              <CompanyAvatar name={c.name} size="sm" />
              <span className="min-w-0">
                <span className="block truncate text-foreground" title={c.name}>
                  {c.name}
                </span>
                <Badge variant="outline">{t(`reason.${c.reason}`)}</Badge>
              </span>
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={t('linkThis', { name: c.name })}
              disabled={link.isPending}
              loading={link.isPending && link.variables?.companyId === c.partyId}
              onClick={() => link.mutate({ partyId: person.id, companyId: c.partyId, version: person.version })}
            >
              {t('linkShort')}
            </Button>
          </li>
        ))}
      </ul>
      {link.error && <ErrorText>{errorMessage(link.error)}</ErrorText>}
    </div>
  );
}

// A person's company: the name (linked to Company Detail), and (for owners, admins and members) a way to link, change or clear it.
export function PersonCompany({ person, canEdit }: { person: Contact; canEdit: boolean }) {
  const t = useTranslations('contacts.company');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [picking, setPicking] = useState(false);
  const trigger = useFocusBackOnClose(picking);
  const set = useMutation(orpc.parties.setCompany.mutationOptions({ onSuccess: () => { setPicking(false); refreshParties(); } }));
  const link = (companyId: string | null) => set.mutate({ partyId: person.id, companyId, version: person.version });
  return (
    <div className="space-y-2" data-testid="person-company">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="text-subtle-foreground">{t('label')}</span>
        {person.company ? (
          <Link
            to="/$slug/companies/$companyId"
            params={{ slug, companyId: person.company.id }}
            search={{}}
            className={`inline-flex items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline ${PHONE_TARGET}`}
            data-testid="person-company-link"
          >
            <CompanyAvatar name={person.company.name} size="xs" />
            <span>{person.company.name}</span>
          </Link>
        ) : (
          <span className="text-foreground">{t('none')}</span>
        )}
        {canEdit && !picking && (
          <>
            <Button ref={trigger} type="button" variant="outline" size="sm" className={PHONE_TARGET} onClick={() => setPicking(true)}>
              {person.company ? t('change') : t('set')}
            </Button>
            {person.company && (
              <Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} disabled={set.isPending} onClick={() => link(null)}>
                {t('clear')}
              </Button>
            )}
          </>
        )}
      </div>
      {picking && <PartyPicker kind="organization" label={t('search')} exclude={(c) => c.id === person.company?.id} reserve={1} busy={set.isPending} onPick={(c) => link(c.id)} onCancel={() => setPicking(false)} />}
      {canEdit && !picking && !person.company && <CompanySuggestions person={person} />}
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </div>
  );
}

// A company's people: who works here (each linked to Contact Detail and removable), and a picker to add a person (who leaves their earlier company, a person has one).
export function CompanyPeople({ company, canEdit }: { company: Contact; canEdit: boolean }) {
  const t = useTranslations('contacts.company');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [adding, setAdding] = useState(false);
  const trigger = useFocusBackOnClose(adding);
  // Every page of the people who work here, so the one at the 51st place can be unlinked too. The key sits under the contacts' own, so a link anywhere refreshes it.
  const people = useInfiniteQuery({
    queryKey: [...orpc.crm.contacts.key(), 'company-people', company.id],
    queryFn: ({ pageParam }) => client.crm.contacts.list({ filters: { v: 1, all: [{ field: 'company', op: 'is', value: company.id }] }, limit: PEOPLE_LIMIT, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const set = useMutation(orpc.parties.setCompany.mutationOptions({ onSuccess: () => { setAdding(false); refreshParties(); } }));
  const items = people.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <div className="space-y-2" data-testid="company-people">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-muted-foreground">{t('people')}</p>
        {canEdit && !adding && (
          <Button ref={trigger} type="button" variant="outline" size="sm" className={PHONE_TARGET} onClick={() => setAdding(true)}>
            {t('addPerson')}
          </Button>
        )}
      </div>
      {people.error ? (
        <ErrorText>{errorMessage(people.error)}</ErrorText>
      ) : items.length === 0 ? (
        <p className="text-sm text-subtle-foreground">{people.isPending ? '' : t('peopleNone')}</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {items.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <Link
                  to="/$slug/contacts/$contactId"
                  params={{ slug, contactId: p.id }}
                  search={{}}
                  className={`inline-flex items-center font-medium text-foreground underline-offset-4 hover:underline ${PHONE_TARGET}`}
                  data-testid="company-person-link"
                >
                  {p.name}
                </Link>
                {p.jobTitle && <span className="text-xs text-muted-foreground">{p.jobTitle}</span>}
                {p.phone && <span className="text-xs text-muted-foreground">{p.phone}</span>}
              </div>
              {canEdit && (
                <Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} disabled={set.isPending} aria-label={t('unlink', { name: p.name })} onClick={() => set.mutate({ partyId: p.id, companyId: null, version: p.version })}>
                  {t('clear')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {people.hasNextPage && (
        <Button type="button" variant="outline" size="sm" className={PHONE_TARGET} loading={people.isFetchingNextPage} onClick={() => void people.fetchNextPage()}>
          {t('peopleLoadMore', { shown: items.length, total: company.peopleCount })}
        </Button>
      )}
      {adding && <PartyPicker kind="person" label={t('searchPerson')} exclude={(c) => items.some((p) => p.id === c.id)} reserve={items.length} busy={set.isPending} onPick={(p) => set.mutate({ partyId: p.id, companyId: company.id, version: p.version })} onCancel={() => setAdding(false)} />}
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </div>
  );
}
