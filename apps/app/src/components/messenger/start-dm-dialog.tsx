// SPDX-License-Identifier: AGPL-3.0-only
// Accessible Start DM picker dialog for Ludy Messenger (#9639, Refs #9274).
import { useMutation } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MessengerChannelView } from '@ludy/kernel-contract';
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
import { ErrorText } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';

export interface MessengerOrgMember {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email: string;
  readonly role: string;
  readonly avatarFileId?: string | null | undefined;
}

export interface StartDmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  members: readonly MessengerOrgMember[];
  currentUserId: string | undefined;
  onOpened: (channel: MessengerChannelView) => void;
}

export function StartDmDialog({
  open,
  onOpenChange,
  members,
  currentUserId,
  onOpened,
}: StartDmDialogProps) {
  const t = useTranslations('messenger.dmDialog');
  const [search, setSearch] = useState('');

  const openDm = useMutation(
    orpc.messenger.dmOpen.mutationOptions({
      onSuccess: async (channel) => {
        setSearch('');
        onOpenChange(false);
        await queryClient.invalidateQueries({
          predicate: (q) => Array.isArray(q.queryKey[0]) && q.queryKey[0].join('.') === 'messenger.channelList',
        });
        onOpened(channel);
      },
    }),
  );

  const peers = useMemo(() => {
    const others = members.filter((m) => m.userId !== currentUserId);
    const needle = search.trim().toLowerCase();
    if (!needle) return others;
    return others.filter(
      (m) =>
        (m.displayName?.toLowerCase().includes(needle) ?? false) ||
        m.email.toLowerCase().includes(needle),
    );
  }, [members, currentUserId, search]);

  const otherMembersExist = members.some((m) => m.userId !== currentUserId);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t('close')}>
        <div data-testid="messenger-start-dm-dialog">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        {otherMembersExist ? (
          <div className="space-y-3">
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('searchPlaceholder')}
              aria-label={t('searchPlaceholder')}
              className="min-h-11 md:min-h-9"
              data-testid="messenger-dm-search"
            />
            {openDm.error ? <ErrorText>{errorMessage(openDm.error)}</ErrorText> : null}
            {peers.length === 0 ? (
              <p className="py-4 text-center text-sm text-muted-foreground">{t('noMatches')}</p>
            ) : (
              <ul className="max-h-64 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70">
                {peers.map((peer) => (
                  <li key={peer.userId}>
                    <button
                      type="button"
                      disabled={openDm.isPending}
                      onClick={() => openDm.mutate({ peerUserId: peer.userId })}
                      className="flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none"
                      data-testid={`messenger-dm-peer-${peer.userId}`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-foreground">
                          {peer.displayName?.trim() || peer.email}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">{peer.email}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <p className="py-4 text-sm text-muted-foreground">{t('empty')}</p>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            className="min-h-11 md:min-h-9"
          >
            {t('close')}
          </Button>
        </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
