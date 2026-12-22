// SPDX-License-Identifier: AGPL-3.0-only
// Owner/admin Messenger Apps & Webhooks management dialog (#11757).
// Manages channel-scoped Incoming Webhooks (create, test App Card, rotate 24h grace, revoke)
// and Outgoing Webhooks (SSRF-safe HTTPS endpoints, HMAC-SHA256 secret reveal/rotation, test ping, deliveries).
// Works completely with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  MessengerChannelView,
  MessengerOutgoingWebhookEventType,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { serverOrigin } from '../../lib/api-base.ts';
import { toast } from '../../lib/toast.ts';

const CHANNEL_SCOPED_OUTGOING_EVENTS: readonly MessengerOutgoingWebhookEventType[] = [
  'message.created',
  'message.card_posted',
];

export interface MessengerWebhooksPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  channel: MessengerChannelView;
}

type TabKey = 'incoming' | 'outgoing';

export function MessengerWebhooksPanel({ open, onOpenChange, channel }: MessengerWebhooksPanelProps) {
  const t = useTranslations('messenger.webhooks');
  const incomingNameId = useId();
  const incomingDescId = useId();
  const outgoingNameId = useId();
  const outgoingUrlId = useId();

  const [tab, setTab] = useState<TabKey>('incoming');
  const [incomingName, setIncomingName] = useState('');
  const [incomingDesc, setIncomingDesc] = useState('');
  const [revealedIncoming, setRevealedIncoming] = useState<{
    name: string;
    hookUrl: string;
    token: string;
  } | null>(null);

  const [outgoingName, setOutgoingName] = useState('');
  const [outgoingUrl, setOutgoingUrl] = useState('');
  const [outgoingEvents, setOutgoingEvents] = useState<MessengerOutgoingWebhookEventType[]>([
    'message.created',
    'message.card_posted',
  ]);
  const [revealedOutgoing, setRevealedOutgoing] = useState<{
    name: string;
    secret: string;
  } | null>(null);

  // Never keep one-time revealed secrets in component state across dialog close or channel switch.
  useEffect(() => {
    setRevealedIncoming(null);
    setRevealedOutgoing(null);
  }, [open, channel.id]);

  const incomingQuery = useQuery({
    ...orpc.messenger.incomingWebhookList.queryOptions({ input: { channelId: channel.id } }),
    enabled: open,
  });

  const outgoingQuery = useQuery({
    ...orpc.messenger.outgoingWebhookList.queryOptions({ input: { channelId: channel.id } }),
    enabled: open,
  });

  const outgoingItemsForQuery = outgoingQuery.data?.items ?? [];
  const primaryWebhookId = outgoingItemsForQuery[0]?.id;

  const deliveriesQuery = useQuery({
    ...orpc.messenger.outgoingWebhookDeliveries.queryOptions({
      input: {
        ...(primaryWebhookId ? { webhookId: primaryWebhookId } : {}),
        limit: 20,
      },
    }),
    enabled: open && tab === 'outgoing' && outgoingItemsForQuery.length > 0,
  });

  const invalidateWebhooks = async () => {
    await queryClient.invalidateQueries({
      predicate: (query) => {
        const path = Array.isArray(query.queryKey[0]) ? query.queryKey[0].join('.') : '';
        return (
          path.startsWith('messenger.incomingWebhook') ||
          path.startsWith('messenger.outgoingWebhook') ||
          path === 'messenger.messageList'
        );
      },
    });
  };

  const createIncoming = useMutation(
    orpc.messenger.incomingWebhookCreate.mutationOptions({
      onSuccess: async (res) => {
        const origin = serverOrigin();
        setRevealedIncoming({
          name: res.webhook.name,
          hookUrl: `${origin}${res.hookPath}`,
          token: res.token,
        });
        setIncomingName('');
        setIncomingDesc('');
        toast(t('incoming.createdToast', { name: res.webhook.name }), 'success');
        await invalidateWebhooks();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const rotateIncoming = useMutation(
    orpc.messenger.incomingWebhookRotate.mutationOptions({
      onSuccess: async (res) => {
        setRevealedIncoming({
          name: res.webhook.name,
          hookUrl: '',
          token: res.token,
        });
        toast(t('incoming.rotatedToast', { name: res.webhook.name }), 'success');
        await invalidateWebhooks();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const revokeIncoming = useMutation(
    orpc.messenger.incomingWebhookRevoke.mutationOptions({
      onSuccess: async (res) => {
        toast(t('incoming.revokedToast', { name: res.name }), 'success');
        await invalidateWebhooks();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const testIncoming = useMutation(
    orpc.messenger.incomingWebhookTest.mutationOptions({
      onSuccess: async () => {
        toast(t('incoming.testSentToast'), 'success');
        await invalidateWebhooks();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const createOutgoing = useMutation(
    orpc.messenger.outgoingWebhookCreate.mutationOptions({
      onSuccess: async (res) => {
        setRevealedOutgoing({ name: res.webhook.name, secret: res.secret });
        setOutgoingName('');
        setOutgoingUrl('');
        toast(t('outgoing.createdToast', { name: res.webhook.name }), 'success');
        await invalidateWebhooks();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const rotateOutgoing = useMutation(
    orpc.messenger.outgoingWebhookRotate.mutationOptions({
      onSuccess: async (res) => {
        setRevealedOutgoing({ name: res.webhook.name, secret: res.secret });
        toast(t('outgoing.rotatedToast', { name: res.webhook.name }), 'success');
        await invalidateWebhooks();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const deleteOutgoing = useMutation(
    orpc.messenger.outgoingWebhookDelete.mutationOptions({
      onSuccess: async () => {
        toast(t('outgoing.deletedToast'), 'success');
        await invalidateWebhooks();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const pingOutgoing = useMutation(
    orpc.messenger.outgoingWebhookPing.mutationOptions({
      onSuccess: async () => {
        toast(t('outgoing.pingQueuedToast'), 'success');
        await invalidateWebhooks();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const handleCreateIncoming = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = incomingName.trim();
    if (!trimmed) return;
    createIncoming.mutate({
      channelId: channel.id,
      name: trimmed,
      description: incomingDesc.trim(),
    });
  };

  const handleCreateOutgoing = (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = outgoingName.trim();
    const trimmedUrl = outgoingUrl.trim();
    if (!trimmedName || !trimmedUrl || outgoingEvents.length === 0) return;
    createOutgoing.mutate({
      channelId: channel.id,
      name: trimmedName,
      url: trimmedUrl,
      events: outgoingEvents,
      enabled: true,
    });
  };

  const toggleEvent = (ev: MessengerOutgoingWebhookEventType, checked: boolean) => {
    setOutgoingEvents((prev) => {
      if (checked) return prev.includes(ev) ? prev : [...prev, ev];
      return prev.filter((item) => item !== ev);
    });
  };

  const incomingItems = incomingQuery.data ?? [];
  const outgoingItems = outgoingQuery.data?.items ?? [];
  const brokerAvailable = outgoingQuery.data?.brokerAvailable ?? true;
  const visibleWebhookIds = new Set(outgoingItems.map((w) => w.id));
  const deliveries = (deliveriesQuery.data?.items ?? []).filter((d) => visibleWebhookIds.has(d.webhookId));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-2xl"
        closeLabel={t('close')}
        data-testid="messenger-webhooks-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('title', { channel: channel.name })}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div className="flex gap-2 border-b border-border pb-2" role="tablist">
          <Button
            type="button"
            role="tab"
            aria-selected={tab === 'incoming'}
            variant={tab === 'incoming' ? 'default' : 'ghost'}
            size="sm"
            onClick={() => setTab('incoming')}
            className="min-h-11 md:min-h-8"
            data-testid="messenger-webhooks-tab-incoming"
          >
            {t('tabs.incoming')} ({incomingItems.length})
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={tab === 'outgoing'}
            variant={tab === 'outgoing' ? 'default' : 'ghost'}
            size="sm"
            onClick={() => setTab('outgoing')}
            className="min-h-11 md:min-h-8"
            data-testid="messenger-webhooks-tab-outgoing"
          >
            {t('tabs.outgoing')} ({outgoingItems.length})
          </Button>
        </div>

        {tab === 'incoming' ? (
          <div className="space-y-4">
            {revealedIncoming ? (
              <Alert data-testid="messenger-incoming-revealed">
                <AlertDescription className="space-y-2">
                  <p className="text-sm font-medium">{t('incoming.revealNotice', { name: revealedIncoming.name })}</p>
                  {revealedIncoming.hookUrl ? (
                    <CopyField label={t('incoming.urlLabel')} value={revealedIncoming.hookUrl} />
                  ) : null}
                  <CopyField label={t('incoming.tokenLabel')} value={revealedIncoming.token} />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setRevealedIncoming(null)}
                    className="min-h-11 md:min-h-8"
                  >
                    {t('dismissSecret')}
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}

            <form onSubmit={handleCreateIncoming} className="space-y-3 rounded-lg border border-border p-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={incomingNameId}>{t('incoming.nameLabel')}</Label>
                  <Input
                    id={incomingNameId}
                    value={incomingName}
                    onChange={(e) => setIncomingName(e.target.value)}
                    placeholder={t('incoming.namePlaceholder')}
                    maxLength={80}
                    required
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={incomingDescId}>{t('incoming.descLabel')}</Label>
                  <Input
                    id={incomingDescId}
                    value={incomingDesc}
                    onChange={(e) => setIncomingDesc(e.target.value)}
                    placeholder={t('incoming.descPlaceholder')}
                    maxLength={300}
                  />
                </div>
              </div>
              {createIncoming.error ? <ErrorText>{errorMessage(createIncoming.error)}</ErrorText> : null}
              <Button
                type="submit"
                size="sm"
                loading={createIncoming.isPending}
                disabled={createIncoming.isPending || !incomingName.trim()}
                className="min-h-11 md:min-h-8"
                data-testid="messenger-incoming-create-submit"
              >
                {t('incoming.createButton')}
              </Button>
            </form>

            {incomingItems.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('incoming.empty')}</p>
            ) : (
              <ul className="space-y-2">
                {incomingItems.map((hook) => {
                  const isRevoked = !hook.enabled || hook.revokedAt !== null;
                  return (
                    <li
                      key={hook.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3"
                      data-testid={`messenger-incoming-item-${hook.id}`}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-foreground">{hook.name}</span>
                          <Badge variant={isRevoked ? 'destructive' : 'secondary'} className="text-xs">
                            {isRevoked ? t('status.revoked') : t('status.active')}
                          </Badge>
                          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{hook.tokenHint}</code>
                        </div>
                        {hook.description ? (
                          <p className="text-xs text-muted-foreground">{hook.description}</p>
                        ) : null}
                      </div>
                      {!isRevoked ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={testIncoming.isPending}
                            onClick={() => testIncoming.mutate({ webhookId: hook.id })}
                            className="min-h-11 md:min-h-8"
                          >
                            {t('incoming.testButton')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={rotateIncoming.isPending}
                            onClick={() => rotateIncoming.mutate({ webhookId: hook.id })}
                            className="min-h-11 md:min-h-8"
                          >
                            {t('rotateButton')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            disabled={revokeIncoming.isPending}
                            onClick={() => revokeIncoming.mutate({ webhookId: hook.id })}
                            className="min-h-11 md:min-h-8"
                          >
                            {t('revokeButton')}
                          </Button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {!brokerAvailable ? (
              <Alert>
                <AlertDescription>{t('outgoing.brokerUnavailable')}</AlertDescription>
              </Alert>
            ) : null}

            {revealedOutgoing ? (
              <Alert data-testid="messenger-outgoing-revealed">
                <AlertDescription className="space-y-2">
                  <p className="text-sm font-medium">{t('outgoing.revealNotice', { name: revealedOutgoing.name })}</p>
                  <CopyField label={t('outgoing.secretLabel')} value={revealedOutgoing.secret} />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setRevealedOutgoing(null)}
                    className="min-h-11 md:min-h-8"
                  >
                    {t('dismissSecret')}
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}

            <form onSubmit={handleCreateOutgoing} className="space-y-3 rounded-lg border border-border p-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={outgoingNameId}>{t('outgoing.nameLabel')}</Label>
                  <Input
                    id={outgoingNameId}
                    value={outgoingName}
                    onChange={(e) => setOutgoingName(e.target.value)}
                    placeholder={t('outgoing.namePlaceholder')}
                    maxLength={80}
                    required
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={outgoingUrlId}>{t('outgoing.urlLabel')}</Label>
                  <Input
                    id={outgoingUrlId}
                    type="url"
                    value={outgoingUrl}
                    onChange={(e) => setOutgoingUrl(e.target.value)}
                    placeholder="https://hooks.example.com/ludy"
                    maxLength={2048}
                    required
                  />
                </div>
              </div>
              <fieldset className="space-y-1.5">
                <legend className="text-xs font-medium text-muted-foreground">{t('outgoing.eventsLabel')}</legend>
                <div className="flex flex-wrap gap-3">
                  {CHANNEL_SCOPED_OUTGOING_EVENTS.map((ev) => (
                    <label key={ev} className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs md:min-h-7">
                      <Checkbox
                        checked={outgoingEvents.includes(ev)}
                        onCheckedChange={(checked) => toggleEvent(ev, Boolean(checked))}
                      />
                      <span>{ev}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              {createOutgoing.error ? <ErrorText>{errorMessage(createOutgoing.error)}</ErrorText> : null}
              <Button
                type="submit"
                size="sm"
                loading={createOutgoing.isPending}
                disabled={
                  !brokerAvailable ||
                  createOutgoing.isPending ||
                  !outgoingName.trim() ||
                  !outgoingUrl.trim() ||
                  outgoingEvents.length === 0
                }
                className="min-h-11 md:min-h-8"
                data-testid="messenger-outgoing-create-submit"
              >
                {t('outgoing.createButton')}
              </Button>
            </form>

            {outgoingItems.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('outgoing.empty')}</p>
            ) : (
              <ul className="space-y-2">
                {outgoingItems.map((hook) => (
                  <li
                    key={hook.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3"
                    data-testid={`messenger-outgoing-item-${hook.id}`}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium text-foreground">{hook.name}</span>
                        <Badge variant={hook.enabled ? 'secondary' : 'outline'} className="text-xs">
                          {hook.enabled ? t('status.active') : t('status.paused')}
                        </Badge>
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{hook.secretHint}</code>
                      </div>
                      <p className="truncate text-xs text-muted-foreground">{hook.url}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!hook.enabled || pingOutgoing.isPending}
                        onClick={() => pingOutgoing.mutate({ webhookId: hook.id })}
                        className="min-h-11 md:min-h-8"
                      >
                        {t('outgoing.pingButton')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!brokerAvailable || rotateOutgoing.isPending}
                        onClick={() => rotateOutgoing.mutate({ webhookId: hook.id })}
                        className="min-h-11 md:min-h-8"
                      >
                        {t('rotateButton')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        disabled={deleteOutgoing.isPending}
                        onClick={() => deleteOutgoing.mutate({ webhookId: hook.id })}
                        className="min-h-11 md:min-h-8"
                      >
                        {t('deleteButton')}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {deliveries.length > 0 ? (
              <div className="space-y-1.5 border-t border-border pt-3">
                <h4 className="text-xs font-semibold text-muted-foreground">
                  {t('outgoing.recentDeliveries')}
                </h4>
                <ul className="space-y-1">
                  {deliveries.slice(0, 10).map((d) => (
                    <li
                      key={d.id}
                      className="flex items-center justify-between gap-2 rounded border border-border/60 px-2.5 py-1.5 text-xs"
                    >
                      <span className="font-mono">{d.eventType}</span>
                      <div className="flex items-center gap-2">
                        {d.lastCode !== null ? <span className="tabular-nums">HTTP {d.lastCode}</span> : null}
                        <Badge variant={d.status === 'sent' ? 'secondary' : d.status === 'failed' ? 'destructive' : 'outline'}>
                          {d.status}
                        </Badge>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
