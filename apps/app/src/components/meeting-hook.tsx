// SPDX-License-Identifier: AGPL-3.0-only
// "Gửi biên bản tới địa chỉ của tôi" (Meetings A6, #3164): a member's own webhook for the minutes they publish. The owner of the organization turns the feature on (off by default);
// each member then gives one https address and ticks what goes there beyond the always-sent ids and times (title, summary, decisions, action items; never the transcript, audio, video
// or attendee contact details). The text leaves Ludy and cannot be recalled, and the screen says so before anything is saved. The secret that signs the message is shown once, right
// after it is made or rotated, and Ludy keeps it only sealed. No AI takes part on this screen; the minutes are what a person approved by publishing.
import { useQuery, useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { MEETING_HOOK_FIELDS, mcpWakeUrlProblem, type MeetingHookField, type MeetingHookWithSecret } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  copyIntegrationText,
  countWebhookPayloadFields,
  formatWebhookSampleJson,
  resolveWebhookPausePayload,
} from '../lib/meeting-integrations-workbench.ts';
import { ErrorText } from './ui.tsx';

// The host of an address (never its path, which can carry a token).
const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

const COPY_FEEDBACK_MS = 3_000;

export function MeetingHookCard() {
  const t = useTranslations('meetings.hook');
  const locale = useLocale();
  const f = useFormat();
  const urlErrorId = useId();
  const query = useQuery(orpc.meetings.hook.get.queryOptions({ input: {} }));
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const isOwner = orgQuery.data?.role === 'owner';
  const view = query.data?.hook ?? null;
  const switchOn = query.data?.switchOn ?? false;
  const sealing = query.data?.sealing ?? true;
  const [open, setOpen] = useState(false);
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [fields, setFields] = useState<readonly MeetingHookField[] | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [secretCopyStatus, setSecretCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [sampleCopyStatus, setSampleCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');

  const mountedRef = useRef(true);
  const secretCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sampleCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const secretCopyEpochRef = useRef(0);
  const sampleCopyEpochRef = useRef(0);

  const clearSecretCopyTimer = () => {
    if (secretCopyTimerRef.current !== null) {
      clearTimeout(secretCopyTimerRef.current);
      secretCopyTimerRef.current = null;
    }
  };

  const clearSampleCopyTimer = () => {
    if (sampleCopyTimerRef.current !== null) {
      clearTimeout(sampleCopyTimerRef.current);
      sampleCopyTimerRef.current = null;
    }
  };

  const resetSecretCopy = () => {
    secretCopyEpochRef.current += 1;
    clearSecretCopyTimer();
    setSecretCopyStatus('idle');
  };

  const resetSampleCopy = () => {
    sampleCopyEpochRef.current += 1;
    clearSampleCopyTimer();
    setSampleCopyStatus('idle');
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearSecretCopyTimer();
      clearSampleCopyTimer();
    };
  }, []);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.meetings.hook.key() });
  const test = useMutation(orpc.meetings.hook.test.mutationOptions({ onSuccess: refresh, onError: refresh }));
  const save = useMutation(
    orpc.meetings.hook.set.mutationOptions({
      onSuccess: (r: MeetingHookWithSecret) => {
        if (mountedRef.current) {
          setUrlDraft(null);
          setFields(null);
          setConfirmClear(false);
          test.reset();
          if (r.secret) {
            resetSecretCopy();
            setSecret(r.secret);
          }
        }
        refresh();
      },
      onError: refresh,
    }),
  );
  const rotate = useMutation(
    orpc.meetings.hook.rotateSecret.mutationOptions({
      onSuccess: (r: MeetingHookWithSecret) => {
        if (mountedRef.current) {
          setConfirmClear(false);
          if (r.secret) {
            resetSecretCopy();
            setSecret(r.secret);
          }
        }
        refresh();
      },
      onError: refresh,
    }),
  );
  const flip = useMutation(
    orpc.meetings.hook.switch.mutationOptions({
      onSuccess: () => {
        if (mountedRef.current) {
          setConfirmClear(false);
          resetSecretCopy();
          setSecret(null);
          setUrlDraft(null);
          setFields(null);
          test.reset();
          resetSampleCopy();
        }
        refresh();
      },
      onError: refresh,
    }),
  );
  const clear = useMutation(
    orpc.meetings.hook.clear.mutationOptions({
      onSuccess: () => {
        if (mountedRef.current) {
          setConfirmClear(false);
          resetSecretCopy();
          resetSampleCopy();
          setSecret(null);
          setUrlDraft(null);
          setFields(null);
          test.reset();
        }
        refresh();
      },
      onError: refresh,
    }),
  );

  useEffect(() => {
    if (!confirmClear) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !clear.isPending) {
        event.preventDefault();
        event.stopPropagation();
        setConfirmClear(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [confirmClear, clear.isPending]);

  if (query.isPending) return null;
  const shownUrl = urlDraft ?? view?.url ?? '';
  const shownFields = fields ?? view?.fields ?? [];
  const fieldCounts = countWebhookPayloadFields(shownFields);
  const urlProblem = shownUrl.trim() === '' ? null : mcpWakeUrlProblem(shownUrl.trim());
  const canSave = switchOn && sealing && shownUrl.trim() !== '' && urlProblem === null && !save.isPending;
  const savedUrlValid = view !== null && view.url.trim() !== '' && mcpWakeUrlProblem(view.url.trim()) === null;
  const canPause = switchOn && sealing && view !== null && view.enabled && savedUrlValid && !save.isPending;
  const isSaving = save.isPending && save.variables?.enabled !== false;
  const isPausing = save.isPending && save.variables?.enabled === false;

  const resetOtherMutations = () => {
    save.reset();
    rotate.reset();
    clear.reset();
    test.reset();
    flip.reset();
  };

  const submitSave = () => {
    resetOtherMutations();
    setConfirmClear(false);
    save.mutate({ url: shownUrl.trim(), fields: [...shownFields], enabled: true });
  };

  const submitPause = () => {
    if (!view) return;
    resetOtherMutations();
    setConfirmClear(false);
    save.mutate(resolveWebhookPausePayload(view));
  };

  const toggleField = (field: MeetingHookField, on: boolean) => {
    if (test.isSuccess || test.error) test.reset();
    resetSampleCopy();
    setFields(MEETING_HOOK_FIELDS.filter((x) => (x === field ? on : shownFields.includes(x))));
  };

  const toggleOpen = () => {
    const next = !open;
    setConfirmClear(false);
    test.reset();
    resetSampleCopy();
    if (!next) {
      setUrlDraft(null);
      setFields(null);
    }
    setOpen(next);
  };

  const dismissSecret = () => {
    resetSecretCopy();
    setSecret(null);
  };

  const handleCopySecret = async () => {
    if (!secret) return;
    const epoch = ++secretCopyEpochRef.current;
    clearSecretCopyTimer();
    const ok = await copyIntegrationText(secret);
    if (!mountedRef.current || secretCopyEpochRef.current !== epoch) return;
    setSecretCopyStatus(ok ? 'copied' : 'failed');
    secretCopyTimerRef.current = setTimeout(() => {
      if (!mountedRef.current || secretCopyEpochRef.current !== epoch) return;
      setSecretCopyStatus('idle');
      secretCopyTimerRef.current = null;
    }, COPY_FEEDBACK_MS);
  };

  const handleCopySampleJson = async () => {
    const epoch = ++sampleCopyEpochRef.current;
    clearSampleCopyTimer();
    const ok = await copyIntegrationText(formatWebhookSampleJson(shownFields, locale));
    if (!mountedRef.current || sampleCopyEpochRef.current !== epoch) return;
    setSampleCopyStatus(ok ? 'copied' : 'failed');
    sampleCopyTimerRef.current = setTimeout(() => {
      if (!mountedRef.current || sampleCopyEpochRef.current !== epoch) return;
      setSampleCopyStatus('idle');
      sampleCopyTimerRef.current = null;
    }, COPY_FEEDBACK_MS);
  };

  const handleConfirmEscape = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && !event.nativeEvent?.isComposing && !clear.isPending) {
      event.preventDefault();
      event.stopPropagation();
      setConfirmClear(false);
    }
  };

  const error = save.error ?? rotate.error ?? clear.error ?? test.error ?? flip.error;

  return (
    <Card data-testid="meeting-hook">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>{t('title')}</CardTitle>
        <CardDescription>{t('hint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {isOwner && (
          <div className="flex flex-wrap items-center gap-2" data-testid="meeting-hook-switch">
            <span className="font-medium text-foreground">{t('switchLabel')}</span>
            <Badge variant={switchOn ? 'default' : 'outline'}>{switchOn ? t('switchOn') : t('switchOff')}</Badge>
            <Button
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={flip.isPending}
              disabled={flip.isPending}
              onClick={() => {
                resetOtherMutations();
                setConfirmClear(false);
                flip.mutate({ on: !switchOn });
              }}
            >
              {switchOn ? t('switchTurnOff') : t('switchTurnOn')}
            </Button>
            {switchOn && <span className="text-xs text-muted-foreground">{t('switchOffNote')}</span>}
          </div>
        )}
        {!sealing && (
          <p role="alert" className="text-destructive" data-testid="meeting-hook-nosealing">
            {t('noSealing')}
          </p>
        )}
        {!switchOn ? (
          <div className="space-y-2">
            <p className="text-muted-foreground" data-testid="meeting-hook-disabled">
              {isOwner ? t('offOwner') : t('offMember')}
            </p>
            {view && (
              <p className="flex flex-wrap items-center gap-2 text-subtle-foreground" data-testid="meeting-hook-saved">
                <span>{t('savedWhileOff', { host: hostOf(view.url) })}</span>
                {confirmClear ? (
                  <span className="flex gap-2" role="alertdialog" aria-label={t('confirmClear')} onKeyDown={handleConfirmEscape}>
                    <Button
                      size="sm"
                      variant="destructive"
                      type="button"
                      className="max-md:min-h-11"
                      loading={clear.isPending}
                      disabled={clear.isPending}
                      onClick={() => {
                        resetOtherMutations();
                        clear.mutate({});
                      }}
                    >
                      {t('clear')}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      className="max-md:min-h-11"
                      disabled={clear.isPending}
                      onClick={() => setConfirmClear(false)}
                    >
                      {t('cancel')}
                    </Button>
                  </span>
                ) : (
                  <Button size="sm" variant="outline" type="button" className="max-md:min-h-11" onClick={() => setConfirmClear(true)}>
                    {t('clear')}
                  </Button>
                )}
              </p>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <p className="rounded-md border border-border p-2 text-foreground" data-testid="meeting-hook-warning">
              {t('outside')}
            </p>
            <p className="flex flex-wrap items-center gap-2 text-subtle-foreground">
              {!view && <span>{t('notSet')}</span>}
              {view && view.enabled && <Badge>{t('on')}</Badge>}
              {view && !view.enabled && <Badge variant="destructive">{view.pausedReason === 'failing' ? t('pausedFailing') : t('off')}</Badge>}
              {view?.lastDeliveryAt && <span>{t(view.lastStatus === 'failed' ? 'lastFailed' : 'lastSent', { at: f.dateTime(view.lastDeliveryAt) })}</span>}
              <Button size="sm" variant="outline" className="max-md:min-h-11" aria-expanded={open} onClick={toggleOpen}>
                {open ? t('close') : view ? t('edit') : t('set')}
              </Button>
            </p>
            {view && view.enabled && view.consecutiveFailures > 0 && <p className="text-destructive">{t('failing', { count: view.consecutiveFailures })}</p>}
            {secret && (
              <div className="space-y-2 rounded-md border border-border p-2" data-testid="meeting-hook-secret">
                <p className="font-medium text-foreground">{t('secretOnce')}</p>
                <code className="block break-all rounded bg-muted px-2 py-1 text-foreground">{secret}</code>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    className="max-md:min-h-11"
                    data-testid="meeting-hook-copy-secret"
                    onClick={() => void handleCopySecret()}
                  >
                    {t('workbench.copySecret')}
                  </Button>
                  <Button size="sm" variant="outline" type="button" className="max-md:min-h-11" onClick={dismissSecret}>
                    {t('secretSaved')}
                  </Button>
                </div>
                <p className="text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="meeting-hook-copy-secret-status">
                  {secretCopyStatus === 'copied'
                    ? t('workbench.secretCopied')
                    : secretCopyStatus === 'failed'
                      ? t('workbench.copyFailed')
                      : ''}
                </p>
              </div>
            )}
            {test.isSuccess && (
              <p role="status" aria-live="polite" className="text-subtle-foreground">
                {t('testQueued')}
              </p>
            )}
            {view?.previousUntil && <p className="text-subtle-foreground">{t('overlap', { at: f.dateTime(view.previousUntil) })}</p>}
            {open && (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (canSave) submitSave();
                }}
              >
                <label className="block space-y-1">
                  <span className="text-foreground">{t('url')}</span>
                  <Input
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    placeholder="https://"
                    value={shownUrl}
                    maxLength={2048}
                    aria-invalid={urlProblem !== null}
                    aria-describedby={urlProblem ? urlErrorId : undefined}
                    onChange={(e) => {
                      if (test.isSuccess || test.error) test.reset();
                      setUrlDraft(e.target.value);
                    }}
                  />
                </label>
                {urlProblem && <ErrorText id={urlErrorId}>{t('urlRule')}</ErrorText>}
                <fieldset className="space-y-1">
                  <legend className="text-foreground">{t('fieldsLegend')}</legend>
                  <p className="text-xs text-subtle-foreground">{t('alwaysSent')}</p>
                  {MEETING_HOOK_FIELDS.map((field) => (
                    <label key={field} className="flex items-center gap-2 text-foreground max-md:min-h-11">
                      <Checkbox checked={shownFields.includes(field)} onCheckedChange={(on) => toggleField(field, on === true)} aria-label={t(`field.${field}`)} />
                      <span>{t(`field.${field}`)}</span>
                    </label>
                  ))}
                  <p className="text-xs text-subtle-foreground">{t('neverSent')}</p>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <span className="text-xs text-subtle-foreground" data-testid="meeting-hook-field-count">
                      {t('workbench.payloadFieldCount', {
                        optional: String(fieldCounts.selectedOptional),
                        totalOptional: String(fieldCounts.totalOptional),
                        always: String(fieldCounts.alwaysSent),
                        total: String(fieldCounts.totalFields),
                      })}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      className="max-md:min-h-11"
                      data-testid="meeting-hook-copy-sample"
                      onClick={() => void handleCopySampleJson()}
                    >
                      {t('workbench.copySampleJson')}
                    </Button>
                  </div>
                  <p className="text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="meeting-hook-copy-sample-status">
                    {sampleCopyStatus === 'copied'
                      ? t('workbench.sampleCopied')
                      : sampleCopyStatus === 'failed'
                        ? t('workbench.copyFailed')
                        : ''}
                  </p>
                </fieldset>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" type="submit" className="max-md:min-h-11" loading={isSaving} disabled={!canSave}>
                    {t('save')}
                  </Button>
                  {view && view.enabled && (
                    <Button size="sm" variant="outline" type="button" className="max-md:min-h-11" loading={isPausing} disabled={!canPause} onClick={submitPause}>
                      {t('pause')}
                    </Button>
                  )}
                  {view && (
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      className="max-md:min-h-11"
                      loading={rotate.isPending}
                      disabled={rotate.isPending || !sealing}
                      onClick={() => {
                        resetOtherMutations();
                        setConfirmClear(false);
                        rotate.mutate({});
                      }}
                    >
                      {t('rotate')}
                    </Button>
                  )}
                  {view && view.enabled && (
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      className="max-md:min-h-11"
                      loading={test.isPending}
                      disabled={test.isPending}
                      onClick={() => {
                        resetOtherMutations();
                        setConfirmClear(false);
                        test.mutate({});
                      }}
                    >
                      {t('test')}
                    </Button>
                  )}
                  {view &&
                    (confirmClear ? (
                      <span className="flex gap-2" role="alertdialog" aria-label={t('confirmClear')} onKeyDown={handleConfirmEscape}>
                        <Button
                          size="sm"
                          variant="destructive"
                          type="button"
                          className="max-md:min-h-11"
                          loading={clear.isPending}
                          disabled={clear.isPending}
                          onClick={() => {
                            resetOtherMutations();
                            clear.mutate({});
                          }}
                        >
                          {t('clear')}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          type="button"
                          className="max-md:min-h-11"
                          disabled={clear.isPending}
                          onClick={() => setConfirmClear(false)}
                        >
                          {t('cancel')}
                        </Button>
                      </span>
                    ) : (
                      <Button size="sm" variant="outline" type="button" className="max-md:min-h-11" onClick={() => setConfirmClear(true)}>
                        {t('clear')}
                      </Button>
                    ))}
                </div>
                {view && <p className="text-xs text-subtle-foreground">{t('secretHint', { hint: view.secretHint })}</p>}
              </form>
            )}
          </div>
        )}
        {error && <ErrorText>{errorMessage(error)}</ErrorText>}
      </CardContent>
    </Card>
  );
}
