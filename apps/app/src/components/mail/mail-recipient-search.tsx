// SPDX-License-Identifier: AGPL-3.0-only
// Recipient search over the whole CRM (#14002): the page loads one page of contacts, and what is typed in To, Cc or Bcc
// is looked up on the server when the CRM holds more.
import { useMemo, useState, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { orpc } from '../../lib/api.ts';
import { SEARCH_VALUE_MAX } from '../../lib/contact-duplicate.ts';
import { useDebounced } from '../../lib/use-debounced.ts';
import { buildMailContactSuggestions } from './mail-contact-suggestions.ts';
import { MailRecipientSearchContext } from './mail-recipient-search-context.ts';

const PAUSE_MS = 250;
const FOUND_MAX = 50;

export function MailRecipientSearchProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [token, setToken] = useState('');
  const term = useDebounced(token, PAUSE_MS);
  const contacts = useQuery({
    ...orpc.crm.contacts.list.queryOptions({
      input: {
        filters: {
          v: 1,
          all: [
            { field: 'has_email', op: 'is', value: true },
            { field: 'search', op: 'contains', value: term },
          ],
        },
        limit: FOUND_MAX,
      },
    }),
    enabled: enabled && token !== '' && term !== '' && term.length <= SEARCH_VALUE_MAX,
    staleTime: 60_000,
    // Found rows stay while the next pause is read; the composer filters them by what is typed.
    placeholderData: keepPreviousData,
  });
  const items = enabled ? contacts.data?.items : undefined;
  const value = useMemo(
    () => ({ onTokenChange: setToken, found: buildMailContactSuggestions({ crmContacts: items }) }),
    [items],
  );
  return <MailRecipientSearchContext.Provider value={value}>{children}</MailRecipientSearchContext.Provider>;
}
