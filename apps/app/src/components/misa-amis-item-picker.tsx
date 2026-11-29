// SPDX-License-Identifier: AGPL-3.0-only
// Picking the default item of a MISA connection from the catalogue's items (#4153, follow-up of S3b #4124), under the typed item code field. The API never reads the catalogue (the access code is sealed and only the
// worker opens it): pressing the button asks the worker, which reads the item catalogue in its memory and records at most 300 active entries for this member; the list is held in this component's own state, private to
// the member who asked, emptied when it is closed, after 10 minutes, or when the connection is disconnected. Choosing an entry only fills the typed code field: the default is still kept by "Keep as default", and the
// next check validates the code against the catalogue. The typed code stays the fallback whatever happens here.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MisaAmisItemLookup } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { ITEM_PICK_POLL_MAX_MS, ITEM_PICK_POLL_MS, filterItems } from '../lib/misa-amis-item-pick.ts';
import { ErrorText } from './ui.tsx';

/** The list of entries with its search: presentational, so what a person sees is the same whichever way the list came. A name is shown as text and never logged. */
export function ItemPickerList({
  items,
  truncated,
  term,
  onTerm,
  onPick,
  onSearchMore,
}: {
  items: MisaAmisItemLookup['items'];
  truncated: boolean;
  term: string;
  onTerm: (term: string) => void;
  onPick: (code: string) => void;
  onSearchMore: () => void;
}) {
  const t = useTranslations('misaAmisPreview');
  const id = useId();
  const shown = filterItems(items, term);
  return (
    <div className="space-y-2" data-testid="misa-amis-item-picker-list">
      <label className="block text-xs text-subtle-foreground" htmlFor={`${id}-search`}>
        {t('itemPickSearch')}
      </label>
      <Input id={`${id}-search`} className="max-w-sm" maxLength={64} autoComplete="off" value={term} onChange={(e) => onTerm(e.target.value)} data-testid="misa-amis-item-search" />
      {truncated && (
        <p className="flex flex-wrap items-center gap-2 text-xs text-subtle-foreground" role="status" data-testid="misa-amis-item-truncated">
          {t('itemPickTruncated')}
          <Button type="button" size="sm" variant="outline" disabled={term.trim() === ''} onClick={onSearchMore} data-testid="misa-amis-item-search-more">
            {t('itemPickSearchMore')}
          </Button>
        </p>
      )}
      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground" role="status" data-testid="misa-amis-item-empty">
          {t('itemPickEmpty')}
        </p>
      ) : (
        <ul className="max-h-64 divide-y divide-border overflow-auto rounded-md border border-border" aria-label={t('itemPickList')}>
          {shown.map((item) => (
            <li key={item.code}>
              <button
                type="button"
                className="flex min-h-11 w-full items-baseline gap-3 px-3 py-2 text-left text-sm text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => onPick(item.code)}
                data-testid={`misa-amis-item-${item.code}`}>
                <span className="font-mono">{item.code}</span>
                <span className="text-muted-foreground">{item.name ?? t('itemPickNoName')}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// The open picker: asks the worker once when it opens, reads the answer every two seconds for a minute, and shows what came. Rendered only while open, so a closed picker reads nothing.
function ItemPickerPanel({ connectionId, onPick, onClose }: { connectionId: string; onPick: (code: string) => void; onClose: () => void }) {
  const t = useTranslations('misaAmisPreview');
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [term, setTerm] = useState('');
  const [timedOut, setTimedOut] = useState(false);
  const startedAt = useRef(Date.now());
  const request = useMutation<unknown, Error, string | null>({
    mutationFn: (typed) => client.misaAmis.itemLookups.request(typed === null ? { id: connectionId } : { id: connectionId, term: typed }),
    onSuccess: () => {
      startedAt.current = Date.now();
      setTimedOut(false);
      void queryClient.invalidateQueries({ queryKey: orpc.misaAmis.itemLookups.get.key() });
    },
  });
  // The keyboard focus moves into the panel when it opens (the button that opened it is disabled meanwhile) and goes back to that button when it closes.
  useEffect(() => {
    titleRef.current?.focus();
  }, []);
  // Asked once when the picker opens (a second ask within a minute returns the one that waits).
  const { mutate: ask } = request;
  useEffect(() => {
    ask(null);
  }, [ask]);
  // The wait ends after a minute: the picker then says so and the typed code still works.
  useEffect(() => {
    const timer = setTimeout(() => setTimedOut(true), ITEM_PICK_POLL_MAX_MS);
    return () => clearTimeout(timer);
  }, [request.submittedAt]);
  const lookup = useQuery({
    ...orpc.misaAmis.itemLookups.get.queryOptions({ input: { id: connectionId } }),
    // The list is held in this query only while the picker is open (it is removed when it closes).
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      return state === 'ready' || state === 'failed' || Date.now() - startedAt.current >= ITEM_PICK_POLL_MAX_MS ? false : ITEM_PICK_POLL_MS;
    },
  });
  const data = lookup.data;
  return (
    <section className="mt-2 w-full rounded-md border border-border p-3" aria-labelledby={titleId} data-testid="misa-amis-item-picker">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 id={titleId} ref={titleRef} tabIndex={-1} className="text-xs font-medium text-muted-foreground focus:outline-none">
          {t('itemPickTitle')}
        </h4>
        <Button type="button" size="sm" variant="ghost" onClick={onClose} data-testid="misa-amis-item-close">
          {t('itemPickClose')}
        </Button>
      </div>
      <p className="mt-1 text-xs text-subtle-foreground">{t('itemPickHint')}</p>
      {request.isError && <ErrorText>{errorMessage(request.error)}</ErrorText>}
      <div className="mt-2" aria-busy={data === undefined || data.state === 'requested' || data.state === 'none' ? 'true' : undefined}>
        {data?.state === 'ready' ? (
          <ItemPickerList
            items={data.items}
            truncated={data.truncated}
            term={term}
            onTerm={setTerm}
            onPick={onPick}
            onSearchMore={() => request.mutate(term.trim() === '' ? null : term.trim())}
          />
        ) : data?.state === 'failed' && data.failure !== null ? (
          <p className="text-sm text-warning" role="status" data-testid="misa-amis-item-failed">
            {t(`itemPickFailed.${data.failure}`)}
          </p>
        ) : data?.other === true ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm text-muted-foreground" role="status" data-testid="misa-amis-item-other">
              {t('itemPickOther')}
            </p>
            <Button type="button" size="sm" variant="outline" loading={request.isPending} onClick={() => request.mutate(null)}>
              {t('itemPickReopen')}
            </Button>
          </div>
        ) : timedOut ? (
          <p className="text-sm text-warning" role="status" data-testid="misa-amis-item-timeout">
            {t('itemPickTimeout')}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground" role="status" data-testid="misa-amis-item-waiting">
            {t('itemPickWaiting')}
          </p>
        )}
      </div>
    </section>
  );
}

export function MisaAmisItemPicker({ connectionId, onPick }: { connectionId: string; onPick: (code: string) => void }) {
  const t = useTranslations('misaAmisPreview');
  const triggerId = useId();
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  openRef.current = open;
  // Empties the list: the query that held it goes, and the server empties its copy. Best effort here (the ten minute expiry is the guarantee).
  const empty = () => {
    queryClient.removeQueries({ queryKey: orpc.misaAmis.itemLookups.get.key() });
    void client.misaAmis.itemLookups.close({ id: connectionId }).catch(() => undefined);
  };
  const close = () => {
    setOpen(false);
    empty();
    // The focus goes back to the button that opened the list.
    setTimeout(() => document.getElementById(triggerId)?.focus(), 0);
  };
  // Leaving the screen with the list open empties it too.
  const emptyRef = useRef(empty);
  emptyRef.current = empty;
  useEffect(
    () => () => {
      if (openRef.current) emptyRef.current();
    },
    [],
  );
  return (
    <>
      <Button id={triggerId} type="button" size="sm" variant="outline" disabled={open} onClick={() => setOpen(true)} data-testid="misa-amis-item-pick-open">
        {t('itemPickOpen')}
      </Button>
      {open && (
        <ItemPickerPanel
          connectionId={connectionId}
          onPick={(code) => {
            onPick(code);
            close();
          }}
          onClose={close}
        />
      )}
    </>
  );
}
