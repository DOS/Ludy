// SPDX-License-Identifier: AGPL-3.0-only
// Shared read-only query-input and query-key builders for core rail routes (Mail, Contacts/Companies, Vy Workspace) (#14489).
// Keeps router.tsx hover-intent loaders and lazy route components in exact cache-key parity without pulling route bundles into router.tsx.
import type { QueryKey } from '@tanstack/react-query';
import type {
  FilterAst,
  MailThreadListInput,
  VyActivityFilter,
  VyOutputFilter,
} from '@ludy/kernel-contract';
import { OPEN_TASK_STATUSES } from './agents.ts';

// ---- Mail ----

export type MailPrefetchQuickFilter = 'all' | 'unread' | 'flagged' | 'important' | 'attachments';

export const MAIL_THREAD_LIST_PAGE_SIZE = 30;

export function defaultMailProviderStatusInput(): Record<string, never> {
  return {};
}

export function defaultMailMailboxListInput(): { includeDisconnected: false } {
  return { includeDisconnected: false };
}

export function defaultMailFolderListInput(mailboxId: string): { mailboxId: string } {
  return { mailboxId };
}

export function mailQuickFilterToThreadListFlags(
  filter: MailPrefetchQuickFilter,
): Pick<MailThreadListInput, 'unreadOnly' | 'flaggedOnly' | 'importantOnly' | 'attachmentsOnly'> {
  switch (filter) {
    case 'unread':
      return { unreadOnly: true };
    case 'flagged':
      return { flaggedOnly: true };
    case 'important':
      return { importantOnly: true };
    case 'attachments':
      return { attachmentsOnly: true };
    default:
      return {};
  }
}

export function resolveActiveMailMailbox<T extends { readonly id: string }>(
  mailboxes: readonly T[],
  requestedMailboxId?: string | undefined,
): T | null {
  return (
    (requestedMailboxId ? mailboxes.find((m) => m.id === requestedMailboxId) : undefined) ??
    mailboxes[0] ??
    null
  );
}

export function resolveActiveMailFolder<T extends { readonly id: string; readonly kind: string }>(
  folders: readonly T[],
  requestedFolder?: string | undefined,
): T | null {
  if (folders.length === 0) return null;
  if (requestedFolder) {
    const byId = folders.find((f) => f.id === requestedFolder);
    if (byId) return byId;
    const byKind = folders.find((f) => f.kind === requestedFolder);
    if (byKind) return byKind;
  }
  return folders.find((f) => f.kind === 'inbox') ?? folders[0] ?? null;
}

export function defaultMailThreadListInput(params: {
  readonly mailboxId?: string | null | undefined;
  readonly folderId?: string | null | undefined;
  readonly filter?: MailPrefetchQuickFilter | undefined;
}): {
  mailboxId?: string;
  folderId?: string;
  unreadOnly?: true;
  flaggedOnly?: true;
  importantOnly?: true;
  attachmentsOnly?: true;
  limit: number;
} {
  return {
    ...(params.mailboxId ? { mailboxId: params.mailboxId } : {}),
    ...(params.folderId ? { folderId: params.folderId } : {}),
    ...mailQuickFilterToThreadListFlags(params.filter ?? 'all'),
    limit: MAIL_THREAD_LIST_PAGE_SIZE,
  };
}

// ---- Contacts & Companies ----

export const CRM_PARTY_VIEW_SCOPE = 'crm.party' as const;

export function defaultSavedViewsListInput(scope: string): { scope: string } {
  return { scope };
}

export function defaultCrmCustomFieldsListInput(
  mode: 'people' | 'companies',
): { entityType: 'contact' | 'company' } {
  return { entityType: mode === 'companies' ? 'company' : 'contact' };
}

export function defaultCrmLoyaltyTiersInput(): Record<string, never> {
  return {};
}

export function defaultContactsListFilter(mode: 'people' | 'companies'): FilterAst {
  return {
    v: 1,
    all: [{ field: 'kind', op: 'is', value: mode === 'companies' ? 'organization' : 'person' }],
  };
}

export function defaultContactsListPageInput(
  mode: 'people' | 'companies',
  cursor?: string | undefined,
): { filters: FilterAst; cursor?: string } {
  return {
    filters: defaultContactsListFilter(mode),
    ...(cursor ? { cursor } : {}),
  };
}

export function contactsListOrgQueryKey<TQueryKey extends QueryKey>(
  baseQueryKey: TQueryKey,
  slug: string,
): readonly [...TQueryKey, string] {
  return [...baseQueryKey, slug] as const;
}

// ---- Vy Workspace ----

export const VY_ACTIVITY_LIST_LIMIT = 60;
export const VY_OUTPUTS_LIST_LIMIT = 50;
export const VY_ROUTINES_LIST_LIMIT = 50;

export function defaultVyTasksListInput(): {
  mine: true;
  status: Array<(typeof OPEN_TASK_STATUSES)[number]>;
} {
  return { mine: true, status: [...OPEN_TASK_STATUSES] };
}

export function defaultVyActivityListInput(
  filter: VyActivityFilter = 'all',
): { filter: VyActivityFilter; limit: number } {
  return { filter, limit: VY_ACTIVITY_LIST_LIMIT };
}

export function defaultVyOutputsListInput(
  kind: VyOutputFilter = 'all',
): { kind: VyOutputFilter; limit: number } {
  return { kind, limit: VY_OUTPUTS_LIST_LIMIT };
}

export function defaultVyPendingInboxInput(): { status: 'pending' } {
  return { status: 'pending' };
}

export function defaultVyRoutinesListInput(): { includeArchived: false; limit: number } {
  return { includeArchived: false, limit: VY_ROUTINES_LIST_LIMIT };
}
