// SPDX-License-Identifier: AGPL-3.0-only
// Listening sources management panel (#9894 Slice 2):
// BYO Webhook (one-time secret reveal + curl snippet + rotate + testEvent), Public RSS/News (with failure indicator
// + Scan Now), Owned-Channel Mentions (connected social channels + Scan Now), and MCP connector info card.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { SocialListeningSource, SocialListeningSourceKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { Empty, ErrorText, Notice } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { serverOrigin } from '../lib/api-base.ts';
import { providerName } from '../lib/social.ts';
import {
  WEBHOOK_PRESET_IDS,
  WEBHOOK_SECRET_PLACEHOLDER,
  WEBHOOK_URL_PLACEHOLDER,
  buildWebhookPresetSnippet,
  parseKeywordList,
  safeExternalUrl,
  type WebhookPresetId,
} from '../lib/social-listening.ts';

function CopyIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cn('size-3.5 shrink-0', className)}>
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cn('size-3.5 shrink-0', className)}>
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cn('size-4 shrink-0 transition-transform', className)}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function WebhookSetupPresets({
  webhookUrl,
  signingSecret,
  idPrefix,
  testIdPrefix,
  defaultPreset = 'n8n',
}: {
  webhookUrl: string;
  signingSecret: string;
  idPrefix: string;
  testIdPrefix: string;
  defaultPreset?: WebhookPresetId;
}) {
  const t = useTranslations('social.listening.sources.presets');
  const tListening = useTranslations('social.listening');
  const [activePreset, setActivePreset] = useState<WebhookPresetId>(defaultPreset);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const snippet = buildWebhookPresetSnippet(activePreset, webhookUrl, signingSecret);

  const selectPreset = (next: WebhookPresetId) => {
    setActivePreset(next);
    setCopied(false);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  const handleCopy = async () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(snippet);
        setCopied(true);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 2000);
      }
    } catch {
      // Clipboard unavailable in insecure contexts.
    }
  };

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (index + 1) % WEBHOOK_PRESET_IDS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (index - 1 + WEBHOOK_PRESET_IDS.length) % WEBHOOK_PRESET_IDS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = WEBHOOK_PRESET_IDS.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      const nextId = WEBHOOK_PRESET_IDS[nextIdx];
      if (nextId) {
        selectPreset(nextId);
        if (typeof document !== 'undefined') {
          const el = document.getElementById(`${idPrefix}-tab-${nextId}`);
          if (el && typeof el.focus === 'function') el.focus();
        }
      }
    }
  };

  const tabId = `${idPrefix}-tab-${activePreset}`;
  const panelId = `${idPrefix}-panel`;

  return (
    <div className="space-y-2.5" data-testid={`${testIdPrefix}-container`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label={t('tablistLabel')}
          className="flex flex-wrap gap-1.5"
        >
          {WEBHOOK_PRESET_IDS.map((presetId, idx) => {
            const selected = activePreset === presetId;
            return (
              <Button
                key={presetId}
                id={`${idPrefix}-tab-${presetId}`}
                type="button"
                role="tab"
                size="sm"
                variant={selected ? 'secondary' : 'outline'}
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected ? 0 : -1}
                className="max-md:min-h-11"
                data-testid={`${testIdPrefix}-tab-${presetId}`}
                onClick={() => selectPreset(presetId)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                {t(`tabs.${presetId}`)}
              </Button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            data-testid={`${testIdPrefix}-copy`}
            onClick={() => void handleCopy()}
          >
            {copied ? <CheckIcon className="mr-1.5" /> : <CopyIcon className="mr-1.5" />}
            {copied ? tListening('copied') : tListening('copy')}
          </Button>
          <span className="sr-only" role="status" aria-live="polite" data-testid={`${testIdPrefix}-copy-status`}>
            {copied ? t('copiedAnnouncement') : ''}
          </span>
        </div>
      </div>

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={tabId}
        data-testid={`${testIdPrefix}-panel`}
        className="space-y-1.5"
      >
        <p className="text-xs text-muted-foreground">{t(`hints.${activePreset}`)}</p>
        <pre
          data-testid={`${testIdPrefix}-code`}
          className="max-h-56 overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs text-foreground"
        >
          <code>{snippet}</code>
        </pre>
      </div>
    </div>
  );
}

type Channel = Awaited<ReturnType<typeof client.channels.list>>[number];

interface SecretRevealState {
  sourceName: string;
  webhookUrl: string;
  signingSecret: string;
  rotated: boolean;
}

const EDITABLE_KINDS: readonly Exclude<SocialListeningSourceKind, 'mcp'>[] = ['webhook', 'rss', 'owned_mentions'];

const MONITOR_ERRORS = {
  http: 1,
  not_feed: 1,
  invalid_url: 1,
  blocked: 1,
  dns: 1,
  timeout: 1,
  too_large: 1,
  redirects: 1,
  encoding: 1,
  network: 1,
} as const;

function invalidateListening() {
  void queryClient.invalidateQueries({ queryKey: orpc.social.listening.key() });
}

function ChannelPicker({
  channels,
  value,
  onChange,
  disabled,
}: {
  channels: readonly Channel[];
  value: readonly string[];
  onChange: (ids: string[]) => void;
  disabled: boolean;
}) {
  const t = useTranslations('social.listening.sources');
  if (channels.length === 0) {
    return <p className="text-xs text-muted-foreground">{t('noChannelsYet')}</p>;
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {channels.map((ch) => {
        const active = value.includes(ch.id);
        return (
          <Button
            key={ch.id}
            type="button"
            size="sm"
            variant={active ? 'secondary' : 'outline'}
            aria-pressed={active}
            disabled={disabled}
            className="max-md:min-h-11"
            onClick={() => onChange(active ? value.filter((id) => id !== ch.id) : [...value, ch.id])}
          >
            {providerName(ch.provider)} · {ch.displayName}
          </Button>
        );
      })}
    </div>
  );
}

function SourceRow({
  source,
  channels,
  canManage,
  onEdit,
  onRevealSecret,
}: {
  source: SocialListeningSource;
  channels: readonly Channel[];
  canManage: boolean;
  onEdit: (source: SocialListeningSource) => void;
  onRevealSecret: (state: SecretRevealState) => void;
}) {
  const t = useTranslations('social.listening.sources');
  const tFeedError = useTranslations('social.feeds.errors');
  const f = useFormat();
  const [feedback, setFeedback] = useState<string | null>(null);

  const togglePause = useMutation({
    mutationFn: (paused: boolean) => client.social.listening.sources.update({ id: source.id, paused }),
    onSuccess: invalidateListening,
  });

  const rotateSecret = useMutation({
    mutationFn: () => client.social.listening.sources.rotateSecret({ id: source.id }),
    onSuccess: (res) => {
      invalidateListening();
      onRevealSecret({
        sourceName: res.source.name,
        webhookUrl: `${serverOrigin(true)}${res.webhookPath}`,
        signingSecret: res.signingSecret,
        rotated: true,
      });
    },
  });

  const testEvent = useMutation({
    mutationFn: () => client.social.listening.sources.testEvent({ id: source.id }),
    onSuccess: () => {
      invalidateListening();
      setFeedback(t('testSent'));
    },
  });

  const scanNow = useMutation({
    mutationFn: () => client.social.listening.sources.scanNow({ id: source.id }),
    onSuccess: () => {
      invalidateListening();
      setFeedback(t('scanQueued'));
    },
  });

  const remove = useMutation({
    mutationFn: () => client.social.listening.sources.remove({ id: source.id }),
    onSuccess: invalidateListening,
  });

  const linkedChannels = source.connectionIds
    .map((id) => channels.find((c) => c.id === id))
    .filter((c): c is Channel => c !== undefined);
  const safeFeed = safeExternalUrl(source.feedUrl);
  const rowError = togglePause.error ?? rotateSecret.error ?? testEvent.error ?? scanNow.error ?? remove.error;

  return (
    <Card className="block space-y-2.5 p-4" data-testid="listening-source-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-foreground">{source.name}</h3>
            <Badge variant="outline">{t(`kinds.${source.kind}`)}</Badge>
            {source.paused ? (
              <Badge variant="warning">{t('statusPaused')}</Badge>
            ) : !source.enabled ? (
              <Badge variant="secondary">{t('statusDisabled')}</Badge>
            ) : (
              <Badge variant="success">{t('statusActive')}</Badge>
            )}
          </div>
          {source.kind === 'webhook' && source.secretHint && (
            <p className="text-xs text-muted-foreground">{t('secretHint', { hint: source.secretHint })}</p>
          )}
          {source.kind === 'rss' && safeFeed && (
            <a href={safeFeed} target="_blank" rel="noopener noreferrer" className="block truncate text-xs text-link hover:underline">
              {safeFeed}
            </a>
          )}
          {source.kind === 'owned_mentions' && (
            <p className="text-xs text-muted-foreground">
              {linkedChannels.length > 0
                ? t('channelsSelected', { channels: linkedChannels.map((c) => c.displayName).join(', ') })
                : t('channelsAll')}
            </p>
          )}
        </div>
        <div className="text-right text-xs text-subtle-foreground">
          <div>{t('spikeLabel', { count: source.spikeThreshold })}</div>
          {source.lastEventAt && <div>{t('lastEvent', { when: f.dateTime(source.lastEventAt) })}</div>}
          {source.lastCheckedAt && <div>{t('lastChecked', { when: f.dateTime(source.lastCheckedAt) })}</div>}
        </div>
      </div>

      {(source.keywords.length > 0 || source.negativeKeywords.length > 0) && (
        <div className="flex flex-wrap gap-1.5">
          {source.keywords.map((kw) => (
            <Badge key={`kw-${kw}`} variant="secondary">
              {kw}
            </Badge>
          ))}
          {source.negativeKeywords.map((kw) => (
            <Badge key={`neg-${kw}`} variant="warning">
              {kw}
            </Badge>
          ))}
        </div>
      )}

      {source.lastError && (
        <p className="text-xs text-destructive" data-testid="listening-source-error">
          {t('lastError', {
            failures: source.failures,
            error: tFeedError(Object.hasOwn(MONITOR_ERRORS, source.lastError) ? (source.lastError as keyof typeof MONITOR_ERRORS) : 'other'),
          })}
        </p>
      )}

      {feedback && (
        <p className="text-xs text-foreground" role="status">
          {feedback}
        </p>
      )}

      {canManage && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" onClick={() => onEdit(source)}>
            {t('edit')}
          </Button>
          {source.kind === 'webhook' && (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                disabled={testEvent.isPending}
                onClick={() => {
                  setFeedback(null);
                  testEvent.mutate();
                }}
              >
                {t('sendTest')}
              </Button>
              <ConfirmDialog
                title={t('rotateTitle')}
                description={t('rotateConfirm')}
                confirm={t('rotateConfirmButton')}
                disabled={rotateSecret.isPending}
                render={<Button type="button" size="sm" variant="outline" className="max-md:min-h-11" />}
                onConfirm={() => rotateSecret.mutate()}
              >
                {t('rotateSecret')}
              </ConfirmDialog>
            </>
          )}
          {(source.kind === 'rss' || source.kind === 'owned_mentions') && source.enabled && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={scanNow.isPending}
              data-testid={`listening-scan-now-${source.id}`}
              onClick={() => {
                setFeedback(null);
                scanNow.mutate();
              }}
            >
              {scanNow.isPending ? t('scanning') : t('scanNow')}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            disabled={togglePause.isPending}
            onClick={() => togglePause.mutate(!source.paused)}
          >
            {t(source.paused ? 'resume' : 'pause')}
          </Button>
          <ConfirmDialog
            title={t('removeTitle')}
            description={t('removeConfirm')}
            confirm={t('remove')}
            destructive
            disabled={remove.isPending}
            render={<Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" />}
            onConfirm={() => remove.mutate()}
          >
            {t('remove')}
          </ConfirmDialog>
        </div>
      )}

      {rowError && <ErrorText>{errorMessage(rowError)}</ErrorText>}
    </Card>
  );
}

export function SocialListeningSourcesPanel({
  sources,
  canManage,
}: {
  sources: readonly SocialListeningSource[];
  canManage: boolean;
}) {
  const t = useTranslations('social.listening.sources');
  const tListening = useTranslations('social.listening');
  const tCommon = useTranslations('common');
  const channelsQuery = useQuery({ ...orpc.channels.list.queryOptions({ input: {} }), enabled: canManage });
  const liveChannels = (channelsQuery.data ?? []).filter((c) => c.status !== 'revoked');

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<SocialListeningSource | null>(null);
  const [kind, setKind] = useState<Exclude<SocialListeningSourceKind, 'mcp'>>('webhook');
  const [name, setName] = useState('');
  const [feedUrl, setFeedUrl] = useState('');
  const [connectionIds, setConnectionIds] = useState<string[]>([]);
  const [keywordsText, setKeywordsText] = useState('');
  const [negativeKeywordsText, setNegativeKeywordsText] = useState('');
  const [spikeThreshold, setSpikeThreshold] = useState('3');
  const [reveal, setReveal] = useState<SecretRevealState | null>(null);
  const [presetsOpen, setPresetsOpen] = useState(false);

  const openCreate = (initialKind: Exclude<SocialListeningSourceKind, 'mcp'> = 'webhook') => {
    setEditing(null);
    setKind(initialKind);
    setName('');
    setFeedUrl('');
    setConnectionIds([]);
    setKeywordsText('');
    setNegativeKeywordsText('');
    setSpikeThreshold('3');
    createSource.reset();
    updateSource.reset();
    setFormOpen(true);
  };

  const openEdit = (source: SocialListeningSource) => {
    setEditing(source);
    setKind(source.kind === 'mcp' ? 'webhook' : source.kind);
    setName(source.name);
    setFeedUrl(source.feedUrl ?? '');
    setConnectionIds(source.connectionIds);
    setKeywordsText(source.keywords.join(', '));
    setNegativeKeywordsText(source.negativeKeywords.join(', '));
    setSpikeThreshold(String(source.spikeThreshold));
    createSource.reset();
    updateSource.reset();
    setFormOpen(true);
  };

  const createSource = useMutation({
    mutationFn: () => {
      const parsedSpike = Math.min(100, Math.max(1, Number.parseInt(spikeThreshold, 10) || 3));
      return client.social.listening.sources.create({
        kind,
        name: name.trim(),
        ...(kind === 'rss' ? { feedUrl: feedUrl.trim() } : {}),
        ...(kind === 'owned_mentions' ? { connectionIds } : {}),
        keywords: parseKeywordList(keywordsText),
        negativeKeywords: parseKeywordList(negativeKeywordsText),
        spikeThreshold: parsedSpike,
      });
    },
    onSuccess: (res) => {
      invalidateListening();
      setFormOpen(false);
      if (res.webhookPath && res.signingSecret) {
        setReveal({
          sourceName: res.source.name,
          webhookUrl: `${serverOrigin(true)}${res.webhookPath}`,
          signingSecret: res.signingSecret,
          rotated: false,
        });
      }
    },
  });

  const updateSource = useMutation({
    mutationFn: () => {
      if (!editing) throw new Error('No source selected');
      const parsedSpike = Math.min(100, Math.max(1, Number.parseInt(spikeThreshold, 10) || 3));
      return client.social.listening.sources.update({
        id: editing.id,
        name: name.trim(),
        ...(editing.kind === 'rss' ? { feedUrl: feedUrl.trim() } : {}),
        ...(editing.kind === 'owned_mentions' ? { connectionIds } : {}),
        keywords: parseKeywordList(keywordsText),
        negativeKeywords: parseKeywordList(negativeKeywordsText),
        spikeThreshold: parsedSpike,
      });
    },
    onSuccess: () => {
      invalidateListening();
      setFormOpen(false);
      setEditing(null);
    },
  });

  const saving = createSource.isPending || updateSource.isPending;
  const saveError = createSource.error ?? updateSource.error;
  const canSubmit = name.trim().length > 0 && (kind !== 'rss' || feedUrl.trim().length >= 8) && !saving;

  return (
    <div className="space-y-4" data-testid="listening-sources-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-base font-semibold text-foreground">{t('heading')}</h2>
          <p className="text-xs text-muted-foreground">{t('description')}</p>
        </div>
        {canManage && (
          <Button type="button" size="sm" className="max-md:min-h-11" data-testid="listening-source-add" onClick={() => openCreate('webhook')}>
            {t('add')}
          </Button>
        )}
      </div>

      {!canManage && <Notice>{t('adminOnlyNotice')}</Notice>}

      {sources.length === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <div className="grid gap-3">
          {sources.map((src) => (
            <SourceRow
              key={src.id}
              source={src}
              channels={liveChannels}
              canManage={canManage}
              onEdit={openEdit}
              onRevealSecret={setReveal}
            />
          ))}
        </div>
      )}

      {/* Open-standard BYO webhook setup presets guide (never re-exposes stored secrets) */}
      <Card className="block space-y-3 p-4" data-testid="listening-webhook-presets-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-foreground">{t('presets.cardTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('presets.cardDescription')}</p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-expanded={presetsOpen}
            aria-controls={presetsOpen ? 'listening-webhook-presets-body' : undefined}
            className="max-md:min-h-11"
            data-testid="listening-webhook-presets-toggle"
            onClick={() => setPresetsOpen((prev) => !prev)}
          >
            {presetsOpen ? t('presets.hideGuide') : t('presets.showGuide')}
            <ChevronDownIcon className={cn('ml-1.5', presetsOpen && 'rotate-180')} />
          </Button>
        </div>

        {presetsOpen && (
          <div id="listening-webhook-presets-body" className="space-y-3 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground" data-testid="listening-webhook-presets-note">
              {t('presets.placeholderNote', {
                url: WEBHOOK_URL_PLACEHOLDER,
                secret: WEBHOOK_SECRET_PLACEHOLDER,
              })}
            </p>
            <WebhookSetupPresets
              webhookUrl={WEBHOOK_URL_PLACEHOLDER}
              signingSecret={WEBHOOK_SECRET_PLACEHOLDER}
              idPrefix="listening-guide-preset"
              testIdPrefix="listening-guide-preset"
            />
          </div>
        )}
      </Card>

      {/* MCP connector info card for external AI/automation clients */}
      <Card className="block space-y-3 p-4" data-testid="listening-mcp-card">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('mcp.title')}</h3>
            <Badge variant="outline">MCP</Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('mcp.description')}</p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <CopyField
            value="ludy_social_listening_ingest"
            label={t('mcp.toolLabel')}
            copyLabel={tListening('copy')}
            copiedLabel={tListening('copied')}
          />
          <CopyField
            value="ludy.engage.write"
            label={t('mcp.scopeLabel')}
            copyLabel={tListening('copy')}
            copiedLabel={tListening('copied')}
          />
        </div>
      </Card>

      {/* Create / Edit source sheet */}
      {canManage && (
        <Sheet open={formOpen} onOpenChange={(open) => { setFormOpen(open); if (!open) setEditing(null); }}>
          <SheetContent closeLabel={tCommon('close')} className="sm:max-w-lg" data-testid="listening-source-sheet">
            <SheetHeader>
              <SheetTitle>{editing ? t('editTitle') : t('addTitle')}</SheetTitle>
              <SheetDescription>{t('formHint')}</SheetDescription>
            </SheetHeader>
            <SheetBody>
              <form
                className="space-y-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!canSubmit) return;
                  if (editing) updateSource.mutate();
                  else createSource.mutate();
                }}
              >
                {!editing && (
                  <div className="space-y-1.5">
                    <Label htmlFor="listening-source-kind">{t('kindLabel')}</Label>
                    <NativeSelect
                      id="listening-source-kind"
                      value={kind}
                      disabled={saving}
                      className="w-full"
                      onChange={(e) => setKind(e.target.value as Exclude<SocialListeningSourceKind, 'mcp'>)}
                    >
                      {EDITABLE_KINDS.map((k) => (
                        <NativeSelectOption key={k} value={k}>
                          {t(`kinds.${k}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="listening-source-name">{t('nameLabel')}</Label>
                  <Input
                    id="listening-source-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t('namePlaceholder')}
                    maxLength={120}
                    required
                    disabled={saving}
                  />
                </div>

                {kind === 'rss' && (
                  <div className="space-y-1.5">
                    <Label htmlFor="listening-source-feed-url">{t('feedUrlLabel')}</Label>
                    <Input
                      id="listening-source-feed-url"
                      type="url"
                      value={feedUrl}
                      onChange={(e) => setFeedUrl(e.target.value)}
                      placeholder="https://example.com/rss.xml"
                      required
                      disabled={saving}
                    />
                  </div>
                )}

                {kind === 'owned_mentions' && (
                  <div className="space-y-1.5">
                    <Label>{t('channelsLabel')}</Label>
                    <ChannelPicker
                      channels={liveChannels}
                      value={connectionIds}
                      onChange={setConnectionIds}
                      disabled={saving}
                    />
                    <p className="text-xs text-muted-foreground">{t('channelsHint')}</p>
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="listening-source-keywords">{t('keywordsLabel')}</Label>
                  <Input
                    id="listening-source-keywords"
                    value={keywordsText}
                    onChange={(e) => setKeywordsText(e.target.value)}
                    placeholder={t('keywordsPlaceholder')}
                    disabled={saving}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="listening-source-negative-keywords">{t('negativeKeywordsLabel')}</Label>
                  <Input
                    id="listening-source-negative-keywords"
                    value={negativeKeywordsText}
                    onChange={(e) => setNegativeKeywordsText(e.target.value)}
                    placeholder={t('negativeKeywordsPlaceholder')}
                    disabled={saving}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="listening-source-spike">{t('spikeInputLabel')}</Label>
                  <Input
                    id="listening-source-spike"
                    type="number"
                    min={1}
                    max={100}
                    value={spikeThreshold}
                    onChange={(e) => setSpikeThreshold(e.target.value)}
                    disabled={saving}
                  />
                  <p className="text-xs text-muted-foreground">{t('spikeInputHint')}</p>
                </div>

                {saveError && <ErrorText>{errorMessage(saveError)}</ErrorText>}

                <div className="flex justify-end gap-2 pt-2">
                  <Button type="button" variant="outline" className="max-md:min-h-11" onClick={() => setFormOpen(false)}>
                    {tCommon('cancel')}
                  </Button>
                  <Button type="submit" className="max-md:min-h-11" disabled={!canSubmit} data-testid="listening-source-submit">
                    {editing ? tListening('save') : t('createButton')}
                  </Button>
                </div>
              </form>
            </SheetBody>
          </SheetContent>
        </Sheet>
      )}

      {/* One-time webhook secret reveal modal */}
      <Dialog open={reveal !== null} onOpenChange={(open) => { if (!open) setReveal(null); }}>
        <DialogContent closeLabel={tCommon('close')} className="sm:max-w-xl" data-testid="listening-secret-modal">
          <DialogHeader>
            <DialogTitle>{reveal?.rotated ? t('secretModal.rotatedTitle') : t('secretModal.createdTitle')}</DialogTitle>
            <DialogDescription>{t('secretModal.warningBody')}</DialogDescription>
          </DialogHeader>
          {reveal && (
            <div className="space-y-3">
              <CopyField
                value={reveal.webhookUrl}
                label={t('secretModal.urlLabel')}
                copyLabel={tListening('copy')}
                copiedLabel={tListening('copied')}
                inputTestId="listening-secret-url"
              />
              <CopyField
                value={reveal.signingSecret}
                label={t('secretModal.secretLabel')}
                copyLabel={tListening('copy')}
                copiedLabel={tListening('copied')}
                inputTestId="listening-secret-value"
              />
              <div className="space-y-1.5">
                <p className="text-sm font-medium text-foreground">{t('secretModal.presetsLabel')}</p>
                <WebhookSetupPresets
                  key={reveal.webhookUrl}
                  webhookUrl={reveal.webhookUrl}
                  signingSecret={reveal.signingSecret}
                  idPrefix="listening-secret-preset"
                  testIdPrefix="listening-secret-preset"
                  defaultPreset="curl"
                />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" className="max-md:min-h-11" onClick={() => setReveal(null)}>
              {t('secretModal.done')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
