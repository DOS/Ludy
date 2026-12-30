// SPDX-License-Identifier: AGPL-3.0-only
// What the composer's recipient fields share with the search over the whole CRM (#14002). A context, because two panes
// render the composer; without a provider the fields suggest only what they were given.
import { createContext, useContext } from 'react';
import type { MailContactSuggestion } from './mail-contact-suggestions.ts';

export interface MailRecipientSearch {
  /** The recipient being typed, or '' when none is. */
  onTokenChange: (token: string) => void;
  found: readonly MailContactSuggestion[];
}

export const MailRecipientSearchContext = createContext<MailRecipientSearch>({
  onTokenChange: () => undefined,
  found: [],
});

export const useMailRecipientSearch = () => useContext(MailRecipientSearchContext);
