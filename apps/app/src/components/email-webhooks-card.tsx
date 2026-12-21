// SPDX-License-Identifier: AGPL-3.0-only
// Owner/admin outbound HMAC webhook management & delivery log card for External Email API v1.1 (#10370).
// Supports creating/editing up to 10 HTTPS endpoints, MFA step-up retry on sensitive mutations,
// one-time secret reveal with 24h dual-secret rotation grace, test ping, 7-day circuit-breaker notice,
// and PII-minimal delivery history. Works completely with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Fragment, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  EMAIL_WEBHOOK_EVENT_TYPES,
  type EmailWebhookDeliveryRecord,
  type EmailWebhookDeliveryStatus,
  type EmailWebhookEventType,
  type EmailWebhookListResult,
  type EmailWebhookRecord,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { Empty, ErrorText, ListSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';

export function canManageEmailWebhooks(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

const EVENT_I18N_KEY: Record<
  EmailWebhookEventType,
  'delivered' | 'bounced' | 'complained' | 'unsubscribed'
> = {
  'email.delivered': 'delivered',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
  'email.unsubscribed': 'unsubscribed',
};

export type EmailWebhookStepUpAction = 'create' | 'update' | 'rotate' | 'delete' | 'ping' | 'replay';

const DELIVERY_STATUS_FILTERS: ReadonlyArray<{
  value: EmailWebhookDeliveryStatus | null;
  labelKey: 'deliveryFilterAll' | 'deliveryFilterFailed' | 'deliveryFilterQueued' | 'deliveryFilterSent' | 'deliveryFilterDropped';
}> = [
  { value: null, labelKey: 'deliveryFilterAll' },
  { value: 'failed', labelKey: 'deliveryFilterFailed' },
  { value: 'queued', labelKey: 'deliveryFilterQueued' },
  { value: 'sent', labelKey: 'deliveryFilterSent' },
  { value: 'dropped', labelKey: 'deliveryFilterDropped' },
];

export interface EmailWebhooksViewProps {
  role: string | null | undefined;
  list: EmailWebhookListResult | null;
  deliveries: readonly EmailWebhookDeliveryRecord[];
  deliveriesError?: unknown;
  selectedEndpointId: string | null;
  selectedStatus?: EmailWebhookDeliveryStatus | null;
  revealedSecret: { webhookUrl: string; secret: string; hint: string } | null;
  busyAction?: string | null;
  stepUpAction?: EmailWebhookStepUpAction | null;
  createSuccessVersion?: number;
  onSelectEndpoint?: (endpointId: string | null) => void;
  onSelectStatus?: (status: EmailWebhookDeliveryStatus | null) => void;
  onDismissSecret?: () => void;
  onStepUpVerified?: () => void;
  onStepUpCancel?: () => void;
  onCreate?: (input: { url: string; events: EmailWebhookEventType[] }) => void;
  onUpdate?: (input: {
    endpointId: string;
    url: string;
    events: EmailWebhookEventType[];
    enabled: boolean;
  }) => void;
  onRotateSecret?: (webhook: EmailWebhookRecord) => void;
  onPing?: (webhook: EmailWebhookRecord) => void;
  onReplay?: (delivery: EmailWebhookDeliveryRecord) => void;
  onDelete?: (webhook: EmailWebhookRecord) => void;
}

export function EmailWebhooksView({
  role,
  list,
  deliveries,
  deliveriesError = null,
  selectedEndpointId,
  selectedStatus = null,
  revealedSecret,
  busyAction = null,
  stepUpAction = null,
  createSuccessVersion = 0,
  onSelectEndpoint,
  onSelectStatus,
  onDismissSecret,
  onStepUpVerified,
  onStepUpCancel,
  onCreate,
  onUpdate,
  onRotateSecret,
  onPing,
  onReplay,
  onDelete,
}: EmailWebhooksViewProps) {
  const t = useTranslations('settings.emailWebhooks');
  const f = useFormat();
  const canManage = canManageEmailWebhooks(role);

  const [newUrl, setNewUrl] = useState('');
  const [newEvents, setNewEvents] = useState<EmailWebhookEventType[]>([...EMAIL_WEBHOOK_EVENT_TYPES]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editUrl, setEditUrl] = useState('');
  const [editEvents, setEditEvents] = useState<EmailWebhookEventType[]>([]);
  const [editEnabled, setEditEnabled] = useState(true);
  const [deletingTarget, setDeletingTarget] = useState<EmailWebhookRecord | null>(null);
  const [rotatingTarget, setRotatingTarget] = useState<EmailWebhookRecord | null>(null);
  const [expandedDeliveryId, setExpandedDeliveryId] = useState<string | null>(null);

  const webhooksById = useMemo(() => {
    const map = new Map<string, EmailWebhookRecord>();
    for (const wh of list?.items ?? []) map.set(wh.id, wh);
    return map;
  }, [list?.items]);
  const pendingReplaySourceIds = useMemo(() => {
    const set = new Set<string>();
    for (const d of deliveries) {
      if (d.replayedFromId && (d.status === 'queued' || d.status === 'sent')) {
        set.add(d.replayedFromId);
      }
    }
    return set;
  }, [deliveries]);

  useEffect(() => {
    if (createSuccessVersion > 0) {
      setNewUrl('');
    }
  }, [createSuccessVersion]);

  if (!canManage) {
    return (
      <Card data-testid="email-webhooks-readonly-card">
        <CardHeader className="space-y-1">
          <CardTitle className="text-base">{t('title')}</CardTitle>
          <CardDescription>{t('subtitle')}</CardDescription>
        </CardHeader>
        <CardContent>
          <Alert data-testid="email-webhooks-readonly-notice">
            <AlertDescription>{t('memberReadOnlyNotice')}</AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    );
  }

  const webhooks = list?.items ?? [];
  const brokerAvailable = list?.brokerAvailable ?? true;

  const toggleEventInList = (
    current: readonly EmailWebhookEventType[],
    event: EmailWebhookEventType,
  ): EmailWebhookEventType[] =>
    current.includes(event) ? current.filter((item) => item !== event) : [...current, event];

  const handleCreateSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newUrl.trim();
    if (!trimmed || newEvents.length === 0) return;
    onCreate?.({ url: trimmed, events: newEvents });
  };

  const beginEdit = (wh: EmailWebhookRecord) => {
    setEditingId(wh.id);
    setEditUrl(wh.url);
    setEditEvents([...wh.events]);
    setEditEnabled(wh.enabled);
  };

  const nowMs = Date.now();
  const stepUpLabel =
    stepUpAction === 'create'
      ? t('stepUpCreate')
      : stepUpAction === 'update'
        ? t('stepUpUpdate')
        : stepUpAction === 'rotate'
          ? t('stepUpRotate')
          : stepUpAction === 'delete'
            ? t('stepUpDelete')
            : stepUpAction === 'ping'
              ? t('stepUpPing')
              : stepUpAction === 'replay'
                ? t('stepUpReplay')
                : null;

  return (
    <div className="space-y-4" data-testid="email-webhooks-section">
      <Card data-testid="email-webhooks-card">
        <CardHeader className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">{t('title')}</CardTitle>
            <Badge variant="outline" data-testid="email-webhooks-count-badge">
              {t('endpointCountBadge', { count: f.number(webhooks.length) })}
            </Badge>
          </div>
          <CardDescription>{t('subtitle')}</CardDescription>
        </CardHeader>

        <CardContent className="space-y-5">
          <Alert data-testid="email-webhooks-privacy-banner">
            <AlertDescription className="flex items-center justify-between gap-2">
              <span>{t('privacyIsolationNotice')}</span>
              <InfoPopover label={t('title')} side="bottom" align="end">
                {t('privacyIsolationInfo')}
              </InfoPopover>
            </AlertDescription>
          </Alert>

          {!brokerAvailable ? (
            <Alert data-testid="email-webhooks-broker-missing">
              <AlertDescription>{t('brokerMissingNotice')}</AlertDescription>
            </Alert>
          ) : null}

          {stepUpLabel ? (
            <div data-testid="email-webhooks-step-up">
              <StepUpPrompt
                enroll={false}
                action={stepUpLabel}
                onVerified={() => onStepUpVerified?.()}
                onCancel={() => onStepUpCancel?.()}
              />
            </div>
          ) : null}

          {revealedSecret ? (
            <Alert data-testid="email-webhooks-secret-reveal">
              <AlertDescription className="space-y-2.5">
                <p className="font-medium text-foreground">
                  {t('secretRevealTitle', { url: revealedSecret.webhookUrl, hint: revealedSecret.hint })}
                </p>
                <p className="text-xs text-muted-foreground">{t('secretRevealHint')}</p>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <CopyField
                    value={revealedSecret.secret}
                    label={revealedSecret.hint}
                    copyLabel={t('copySecretButton')}
                    copiedLabel={t('secretCopiedToast')}
                    onCopied={() => toast(t('secretCopiedToast'))}
                    className="flex-1"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11 shrink-0"
                    onClick={() => onDismissSecret?.()}
                    data-testid="email-webhooks-secret-dismiss"
                  >
                    {t('dismissSecretButton')}
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          ) : null}

          {brokerAvailable ? (
            <form
              onSubmit={handleCreateSubmit}
              className="space-y-3 rounded-lg border border-border bg-muted/30 p-4"
              data-testid="email-webhooks-create-form"
            >
              <div className="space-y-1.5">
                <Label htmlFor="email-webhook-new-url">{t('urlLabel')}</Label>
                <Input
                  id="email-webhook-new-url"
                  type="url"
                  className="min-h-11"
                  value={newUrl}
                  placeholder={t('urlPlaceholder')}
                  aria-describedby="email-webhook-new-url-hint"
                  onChange={(e) => setNewUrl(e.target.value)}
                  data-testid="email-webhook-new-url-input"
                />
                <p id="email-webhook-new-url-hint" className="text-xs text-muted-foreground">
                  {t('urlHint')}
                </p>
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground">{t('eventsLabel')}</span>
                <div className="grid gap-2 sm:grid-cols-2">
                  {EMAIL_WEBHOOK_EVENT_TYPES.map((ev) => {
                    const inputId = `email-webhook-new-ev-${ev}`;
                    const checked = newEvents.includes(ev);
                    return (
                      <label
                        key={ev}
                        htmlFor={inputId}
                        className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground"
                      >
                        <Checkbox
                          id={inputId}
                          checked={checked}
                          onCheckedChange={() => setNewEvents((prev) => toggleEventInList(prev, ev))}
                        />
                        <span>{t(`events.${EVENT_I18N_KEY[ev]}`)}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  size="sm"
                  className="min-h-11"
                  loading={busyAction === 'create'}
                  disabled={!newUrl.trim() || newEvents.length === 0}
                  data-testid="email-webhook-create-submit"
                >
                  {t('addEndpointButton')}
                </Button>
              </div>
            </form>
          ) : null}

          {webhooks.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
          ) : (
            <div className="space-y-3" data-testid="email-webhooks-list">
              {webhooks.map((wh) => {
                const isEditing = editingId === wh.id;
                const graceActive =
                  wh.previousExpiresAt !== null && Date.parse(wh.previousExpiresAt) > nowMs;
                const isSelected = selectedEndpointId === wh.id;

                return (
                  <div
                    key={wh.id}
                    className="space-y-3 rounded-lg border border-border bg-card p-4"
                    data-testid={`email-webhook-row-${wh.id}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs break-all text-foreground">{wh.url}</span>
                          <Badge
                            variant={
                              wh.pausedReason === 'failing'
                                ? 'destructive'
                                : wh.enabled
                                  ? 'success'
                                  : 'secondary'
                            }
                            data-testid={`email-webhook-status-${wh.id}`}
                          >
                            {wh.pausedReason === 'failing'
                              ? t('statusPausedFailing')
                              : wh.enabled
                                ? t('statusActive')
                                : t('statusDisabled')}
                          </Badge>
                          {graceActive && wh.previousExpiresAt ? (
                            <Badge variant="warning" data-testid={`email-webhook-grace-${wh.id}`}>
                              {t('rotationGraceBadge', { time: f.dateTime(wh.previousExpiresAt) })}
                            </Badge>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                          <span>
                            {t('keyHintLabel')}: <code className="font-mono">{wh.secretHint}</code>
                          </span>
                          {wh.lastDeliveryAt ? (
                            <span>
                              {t('lastDeliveryLabel', {
                                time: f.dateTime(wh.lastDeliveryAt),
                              })}
                            </span>
                          ) : (
                            <span>{t('neverDeliveredLabel')}</span>
                          )}
                          {wh.consecutiveFailures > 0 ? (
                            <span className="text-destructive">
                              {t('consecutiveFailuresLabel', { count: f.number(wh.consecutiveFailures) })}
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          disabled={!wh.enabled || !brokerAvailable}
                          loading={busyAction === `ping:${wh.id}`}
                          onClick={() => onPing?.(wh)}
                          data-testid={`email-webhook-ping-${wh.id}`}
                        >
                          {t('pingButton')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          disabled={!brokerAvailable}
                          loading={busyAction === `rotate:${wh.id}`}
                          onClick={() => setRotatingTarget(wh)}
                          data-testid={`email-webhook-rotate-${wh.id}`}
                        >
                          {t('rotateSecretButton')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          onClick={() => (isEditing ? setEditingId(null) : beginEdit(wh))}
                          data-testid={`email-webhook-edit-${wh.id}`}
                        >
                          {isEditing ? t('cancelButton') : t('editButton')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant={isSelected ? 'secondary' : 'ghost'}
                          className="min-h-11"
                          onClick={() => onSelectEndpoint?.(isSelected ? null : wh.id)}
                          data-testid={`email-webhook-filter-deliveries-${wh.id}`}
                        >
                          {t('viewDeliveriesButton')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          className="min-h-11"
                          loading={busyAction === `delete:${wh.id}`}
                          onClick={() => setDeletingTarget(wh)}
                          data-testid={`email-webhook-delete-${wh.id}`}
                        >
                          {t('deleteButton')}
                        </Button>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {wh.events.map((ev) => (
                        <Badge key={ev} variant="outline">
                          {t(`events.${EVENT_I18N_KEY[ev]}`)}
                        </Badge>
                      ))}
                    </div>

                    {wh.pausedReason === 'failing' ? (
                      <Alert data-testid={`email-webhook-paused-alert-${wh.id}`}>
                        <AlertDescription>{t('pausedFailingHint')}</AlertDescription>
                      </Alert>
                    ) : null}

                    {isEditing ? (
                      <div
                        className="space-y-3 rounded-md border border-border bg-muted/30 p-3"
                        data-testid={`email-webhook-edit-panel-${wh.id}`}
                      >
                        <div className="space-y-1.5">
                          <Label htmlFor={`email-webhook-edit-url-${wh.id}`}>{t('urlLabel')}</Label>
                          <Input
                            id={`email-webhook-edit-url-${wh.id}`}
                            type="url"
                            className="min-h-11"
                            value={editUrl}
                            aria-describedby={`email-webhook-edit-url-hint-${wh.id}`}
                            onChange={(e) => setEditUrl(e.target.value)}
                          />
                          <p id={`email-webhook-edit-url-hint-${wh.id}`} className="text-xs text-muted-foreground">
                            {t('urlHint')}
                          </p>
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {EMAIL_WEBHOOK_EVENT_TYPES.map((ev) => {
                            const checkId = `email-webhook-edit-${wh.id}-${ev}`;
                            return (
                              <label
                                key={ev}
                                htmlFor={checkId}
                                className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground"
                              >
                                <Checkbox
                                  id={checkId}
                                  checked={editEvents.includes(ev)}
                                  onCheckedChange={() =>
                                    setEditEvents((prev) => toggleEventInList(prev, ev))
                                  }
                                />
                                <span>{t(`events.${EVENT_I18N_KEY[ev]}`)}</span>
                              </label>
                            );
                          })}
                        </div>
                        <label
                          htmlFor={`email-webhook-edit-enabled-${wh.id}`}
                          className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground"
                        >
                          <Checkbox
                            id={`email-webhook-edit-enabled-${wh.id}`}
                            checked={editEnabled}
                            onCheckedChange={(checked) => setEditEnabled(checked === true)}
                          />
                          <span>{t('enabledToggleLabel')}</span>
                        </label>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            className="min-h-11"
                            loading={busyAction === `update:${wh.id}`}
                            disabled={!editUrl.trim() || editEvents.length === 0}
                            onClick={() => {
                              onUpdate?.({
                                endpointId: wh.id,
                                url: editUrl.trim(),
                                events: editEvents,
                                enabled: editEnabled,
                              });
                              setEditingId(null);
                            }}
                            data-testid={`email-webhook-save-${wh.id}`}
                          >
                            {t('saveChangesButton')}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Card data-testid="email-webhook-deliveries-card">
        <CardHeader className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-sm">{t('deliveriesTitle')}</CardTitle>
            {selectedEndpointId ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11"
                onClick={() => onSelectEndpoint?.(null)}
                data-testid="email-webhook-deliveries-show-all"
              >
                {t('showAllDeliveriesButton')}
              </Button>
            ) : null}
          </div>
          <CardDescription className="text-xs">{t('deliveriesSubtitle')}</CardDescription>
          <div
            role="group"
            aria-label={t('deliveryFilterGroupLabel')}
            className="flex flex-wrap items-center gap-2 pt-2"
            data-testid="email-webhook-delivery-status-filters"
          >
            {DELIVERY_STATUS_FILTERS.map((chip) => {
              const active = selectedStatus === chip.value;
              return (
                <Button
                  key={chip.value ?? 'all'}
                  type="button"
                  size="sm"
                  variant={active ? 'secondary' : 'outline'}
                  aria-pressed={active}
                  className="min-h-11"
                  onClick={() => onSelectStatus?.(chip.value)}
                  data-testid={`email-webhook-status-filter-${chip.value ?? 'all'}`}
                >
                  {t(chip.labelKey)}
                </Button>
              );
            })}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {deliveriesError ? (
            <Alert variant="destructive" data-testid="email-webhook-deliveries-error">
              <AlertDescription>{errorMessage(deliveriesError)}</AlertDescription>
            </Alert>
          ) : null}
          {!deliveriesError && deliveries.length === 0 ? (
            <Empty title={t('deliveriesEmptyTitle')} hint={t('deliveriesEmptyHint')} />
          ) : deliveries.length > 0 ? (
            <div data-testid="email-webhook-deliveries-list">
              <Table className="text-xs">
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('deliveryColEvent')}</TableHead>
                    <TableHead>{t('deliveryColStatus')}</TableHead>
                    <TableHead>{t('deliveryColCode')}</TableHead>
                    <TableHead>{t('deliveryColAttempts')}</TableHead>
                    <TableHead>{t('deliveryColTime')}</TableHead>
                    <TableHead>{t('deliveryColActions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {deliveries.map((d) => {
                    const isExpanded = expandedDeliveryId === d.id;
                    const parentWebhook = webhooksById.get(d.endpointId);
                    const endpointDisabled = parentWebhook ? !parentWebhook.enabled : false;
                    const eventUnsubscribed =
                      d.eventType !== 'ping' && parentWebhook
                        ? !parentWebhook.events.includes(d.eventType)
                        : false;
                    const replayBlockedByEndpoint = endpointDisabled || eventUnsubscribed;
                    const hasActiveReplay = d.hasActiveReplay || pendingReplaySourceIds.has(d.id);
                    const payloadText = d.payload ? JSON.stringify(d.payload, null, 2) : null;
                    return (
                      <Fragment key={d.id}>
                        <TableRow data-testid={`email-webhook-delivery-row-${d.id}`}>
                          <TableCell className="py-2.5 font-mono text-xs text-foreground">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span>
                                {d.eventType === 'ping' ? t('pingEventLabel') : t(`events.${EVENT_I18N_KEY[d.eventType]}`)}
                              </span>
                              {d.isReplay || d.replayedFromId ? (
                                <Badge variant="outline" data-testid={`email-webhook-delivery-replayed-${d.id}`}>
                                  {t('replayedBadge')}
                                </Badge>
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell className="py-2.5">
                            <Badge
                              variant={
                                d.status === 'sent'
                                  ? 'success'
                                  : d.status === 'failed'
                                    ? 'destructive'
                                    : d.status === 'dropped'
                                      ? 'secondary'
                                      : 'outline'
                              }
                            >
                              {t(`deliveryStatuses.${d.status}`)}
                            </Badge>
                          </TableCell>
                          <TableCell className="py-2.5 font-mono text-xs text-muted-foreground">
                            {d.lastCode !== null ? String(d.lastCode) : '-'}
                          </TableCell>
                          <TableCell className="py-2.5 text-xs text-muted-foreground tabular-nums">{d.attempts}</TableCell>
                          <TableCell className="py-2.5 text-xs text-muted-foreground">
                            {f.dateTime(d.sentAt ?? d.createdAt)}
                          </TableCell>
                          <TableCell className="py-2.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="min-h-11"
                                aria-expanded={isExpanded}
                                aria-controls={isExpanded ? `email-webhook-delivery-payload-${d.id}` : undefined}
                                onClick={() => setExpandedDeliveryId(isExpanded ? null : d.id)}
                                data-testid={`email-webhook-delivery-inspect-${d.id}`}
                              >
                                {isExpanded ? t('hidePayloadButton') : t('inspectPayloadButton')}
                              </Button>
                              {d.status === 'failed' ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="min-h-11"
                                  disabled={
                                    replayBlockedByEndpoint ||
                                    !brokerAvailable ||
                                    d.payload === null ||
                                    hasActiveReplay
                                  }
                                  loading={busyAction === `replay:${d.id}`}
                                  onClick={() => onReplay?.(d)}
                                  data-testid={`email-webhook-delivery-replay-${d.id}`}
                                >
                                  {t('replayButton')}
                                </Button>
                              ) : null}
                            </div>
                            {d.status === 'failed' && replayBlockedByEndpoint ? (
                              <p
                                className="mt-1 text-right text-xs text-muted-foreground"
                                data-testid={`email-webhook-delivery-replay-hint-${d.id}`}
                              >
                                {t('replayDisabledEndpointHint')}
                              </p>
                            ) : null}
                          </TableCell>
                        </TableRow>
                        {isExpanded ? (
                          <TableRow
                            id={`email-webhook-delivery-payload-${d.id}`}
                            data-testid={`email-webhook-delivery-payload-${d.id}`}
                          >
                            <TableCell colSpan={6} className="bg-muted/20 p-3">
                              <div className="space-y-2">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="text-xs font-medium text-foreground">{t('payloadTitle')}</span>
                                  {payloadText ? (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="min-h-11"
                                      onClick={() => {
                                        void navigator.clipboard
                                          ?.writeText(payloadText)
                                          .then(() => {
                                            toast(t('payloadCopiedToast'));
                                          })
                                          .catch(() => {});
                                      }}
                                      data-testid={`email-webhook-delivery-copy-${d.id}`}
                                    >
                                      {t('copyPayloadButton')}
                                    </Button>
                                  ) : null}
                                </div>
                                {payloadText ? (
                                  <pre
                                    className="overflow-x-auto rounded-md border border-border bg-background p-3 font-mono text-xs text-foreground"
                                    data-testid={`email-webhook-delivery-json-${d.id}`}
                                  >
                                    {payloadText}
                                  </pre>
                                ) : (
                                  <p className="text-xs text-muted-foreground">{t('payloadUnavailable')}</p>
                                )}
                              </div>
                            </TableCell>
                          </TableRow>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={rotatingTarget !== null}
        onOpenChange={(open) => !open && setRotatingTarget(null)}
        title={t('rotateConfirmTitle')}
        description={t('rotateConfirmDescription')}
        confirm={t('rotateSecretButton')}
        disabled={rotatingTarget !== null && busyAction === `rotate:${rotatingTarget.id}`}
        onConfirm={() => {
          if (rotatingTarget) {
            onRotateSecret?.(rotatingTarget);
            setRotatingTarget(null);
          }
        }}
      />

      <ConfirmDialog
        open={deletingTarget !== null}
        onOpenChange={(open) => !open && setDeletingTarget(null)}
        title={t('deleteConfirmTitle')}
        description={t('deleteConfirmDescription', { url: deletingTarget?.url ?? '' })}
        confirm={t('deleteButton')}
        destructive
        disabled={deletingTarget !== null && busyAction === `delete:${deletingTarget.id}`}
        onConfirm={() => {
          if (deletingTarget) {
            onDelete?.(deletingTarget);
            setDeletingTarget(null);
          }
        }}
      />
    </div>
  );
}

export function EmailWebhooksCard({ slug, role }: { slug: string; role: string | null | undefined }) {
  const t = useTranslations('settings.emailWebhooks');
  const canManage = canManageEmailWebhooks(role);
  const [selectedEndpointId, setSelectedEndpointId] = useState<string | null>(null);
  const [selectedStatus, setSelectedStatus] = useState<EmailWebhookDeliveryStatus | null>(null);
  const [revealedSecret, setRevealedSecret] = useState<{
    webhookUrl: string;
    secret: string;
    hint: string;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [stepUpAction, setStepUpAction] = useState<EmailWebhookStepUpAction | null>(null);
  const [createSuccessVersion, setCreateSuccessVersion] = useState(0);

  const deliveriesQuery = useQuery({
    ...orpc.email.webhooks.deliveries.queryOptions({
      input: {
        ...(selectedEndpointId ? { endpointId: selectedEndpointId } : {}),
        ...(selectedStatus ? { status: selectedStatus } : {}),
        limit: 30,
      },
    }),
    enabled: Boolean(slug && canManage),
    refetchInterval: (query) =>
      query.state.data?.items.some((item) => item.status === 'queued') ? 10_000 : false,
  });

  const hasQueuedDeliveries = Boolean(
    deliveriesQuery.data?.items.some((item) => item.status === 'queued'),
  );

  const webhooksQuery = useQuery({
    ...orpc.email.webhooks.list.queryOptions({ input: {} }),
    enabled: Boolean(slug && canManage),
    refetchInterval: hasQueuedDeliveries ? 10_000 : false,
  });

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.email.webhooks.list.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.email.webhooks.deliveries.key() }),
    ]);
  };

  const createMutation = useMutation(
    orpc.email.webhooks.create.mutationOptions({
      onMutate: () => {
        setBusyAction('create');
      },
      onSuccess: async (res) => {
        setStepUpAction(null);
        setCreateSuccessVersion((v) => v + 1);
        toast(t('createdToast'));
        if (res.secret) {
          setRevealedSecret({
            webhookUrl: res.webhook.url,
            secret: res.secret,
            hint: res.webhook.secretHint,
          });
        }
        await invalidateAll();
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setStepUpAction('create');
        } else {
          toast(errorMessage(err), 'error');
        }
      },
      onSettled: () => setBusyAction(null),
    }),
  );

  const updateMutation = useMutation(
    orpc.email.webhooks.update.mutationOptions({
      onMutate: (vars) => {
        setBusyAction(`update:${vars.endpointId}`);
      },
      onSuccess: async () => {
        setStepUpAction(null);
        toast(t('updatedToast'));
        await invalidateAll();
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setStepUpAction('update');
        } else {
          toast(errorMessage(err), 'error');
        }
      },
      onSettled: () => setBusyAction(null),
    }),
  );

  const rotateMutation = useMutation(
    orpc.email.webhooks.rotateSecret.mutationOptions({
      onMutate: (vars) => {
        setBusyAction(`rotate:${vars.endpointId}`);
      },
      onSuccess: async (res) => {
        setStepUpAction(null);
        toast(t('rotatedToast'));
        if (res.secret) {
          setRevealedSecret({
            webhookUrl: res.webhook.url,
            secret: res.secret,
            hint: res.webhook.secretHint,
          });
        }
        await invalidateAll();
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setStepUpAction('rotate');
        } else {
          toast(errorMessage(err), 'error');
        }
      },
      onSettled: () => setBusyAction(null),
    }),
  );

  const pingMutation = useMutation(
    orpc.email.webhooks.ping.mutationOptions({
      onMutate: (vars) => {
        setBusyAction(`ping:${vars.endpointId}`);
      },
      onSuccess: async () => {
        setStepUpAction(null);
        toast(t('pingQueuedToast'));
        await invalidateAll();
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setStepUpAction('ping');
        } else {
          toast(errorMessage(err), 'error');
        }
      },
      onSettled: () => setBusyAction(null),
    }),
  );

  const replayMutation = useMutation(
    orpc.email.webhooks.replay.mutationOptions({
      onMutate: (vars) => {
        setBusyAction(`replay:${vars.deliveryId}`);
      },
      onSuccess: async () => {
        setStepUpAction(null);
        toast(t('replayedToast'));
        await invalidateAll();
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setStepUpAction('replay');
        } else {
          toast(errorMessage(err), 'error');
        }
      },
      onSettled: () => setBusyAction(null),
    }),
  );

  const deleteMutation = useMutation(
    orpc.email.webhooks.delete.mutationOptions({
      onMutate: (vars) => {
        setBusyAction(`delete:${vars.endpointId}`);
      },
      onSuccess: async (res) => {
        setStepUpAction(null);
        toast(t('deletedToast'));
        if (selectedEndpointId === res.endpointId) {
          setSelectedEndpointId(null);
        }
        await invalidateAll();
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setStepUpAction('delete');
        } else {
          toast(errorMessage(err), 'error');
        }
      },
      onSettled: () => setBusyAction(null),
    }),
  );

  const resetCreate = createMutation.reset;
  const resetUpdate = updateMutation.reset;
  const resetRotate = rotateMutation.reset;
  const resetPing = pingMutation.reset;
  const resetReplay = replayMutation.reset;
  const resetDelete = deleteMutation.reset;
  useEffect(() => {
    setRevealedSecret(null);
    setSelectedEndpointId(null);
    setSelectedStatus(null);
    setStepUpAction(null);
    resetCreate();
    resetUpdate();
    resetRotate();
    resetPing();
    resetReplay();
    resetDelete();
  }, [slug, resetCreate, resetUpdate, resetRotate, resetPing, resetReplay, resetDelete]);

  if (!canManage) {
    return (
      <EmailWebhooksView
        role={role}
        list={null}
        deliveries={[]}
        selectedEndpointId={null}
        revealedSecret={null}
      />
    );
  }

  if (webhooksQuery.isPending) {
    return <ListSkeleton />;
  }

  if (webhooksQuery.error) {
    return <ErrorText>{errorMessage(webhooksQuery.error)}</ErrorText>;
  }

  const handleStepUpVerified = () => {
    const action = stepUpAction;
    setStepUpAction(null);
    if (action === 'create' && createMutation.variables) {
      createMutation.mutate(createMutation.variables);
    } else if (action === 'update' && updateMutation.variables) {
      updateMutation.mutate(updateMutation.variables);
    } else if (action === 'rotate' && rotateMutation.variables) {
      rotateMutation.mutate(rotateMutation.variables);
    } else if (action === 'delete' && deleteMutation.variables) {
      deleteMutation.mutate(deleteMutation.variables);
    } else if (action === 'ping' && pingMutation.variables) {
      pingMutation.mutate(pingMutation.variables);
    } else if (action === 'replay' && replayMutation.variables) {
      replayMutation.mutate(replayMutation.variables);
    }
  };

  const handleStepUpCancel = () => {
    setStepUpAction(null);
    createMutation.reset();
    updateMutation.reset();
    rotateMutation.reset();
    deleteMutation.reset();
    pingMutation.reset();
    replayMutation.reset();
  };

  return (
    <EmailWebhooksView
      role={role}
      list={webhooksQuery.data}
      deliveries={deliveriesQuery.data?.items ?? []}
      deliveriesError={deliveriesQuery.error ?? null}
      selectedEndpointId={selectedEndpointId}
      selectedStatus={selectedStatus}
      revealedSecret={revealedSecret}
      busyAction={busyAction}
      stepUpAction={stepUpAction}
      createSuccessVersion={createSuccessVersion}
      onSelectEndpoint={setSelectedEndpointId}
      onSelectStatus={setSelectedStatus}
      onDismissSecret={() => setRevealedSecret(null)}
      onStepUpVerified={handleStepUpVerified}
      onStepUpCancel={handleStepUpCancel}
      onCreate={(input) => createMutation.mutate({ ...input, enabled: true })}
      onUpdate={(input) => updateMutation.mutate(input)}
      onRotateSecret={(wh) => rotateMutation.mutate({ endpointId: wh.id })}
      onPing={(wh) => pingMutation.mutate({ endpointId: wh.id })}
      onReplay={(delivery) =>
        replayMutation.mutate({
          deliveryId: delivery.id,
          idempotencyKey: crypto.randomUUID(),
        })
      }
      onDelete={(wh) => deleteMutation.mutate({ endpointId: wh.id })}
    />
  );
}
