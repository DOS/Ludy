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

// Control (Cc), format/bidi/zero-width (Cf), lone surrogates (Cs), line/paragraph separators (Zl/Zp),
// and invisible filler characters (CGJ, Mongolian vowel separator, Braille blank, Hangul fillers).
const UNSAFE_URL_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u034F\u115F\u1160\u180E\u2800\u3164\uFFA0]/gu;
const HAS_UNSAFE_URL_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u034F\u115F\u1160\u180E\u2800\u3164\uFFA0]/u;

// The host of an https address (never its path, which can carry a token).
export function hostOf(url: string): string {
  if (typeof url !== 'string') return '';
  const cleaned = url.replace(UNSAFE_URL_CHARS_RE, '').trim();
  if (cleaned === '') return '';
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:') return '';
    return parsed.host.replace(UNSAFE_URL_CHARS_RE, '');
  } catch {
    return '';
  }
}

// Validates a pasted or saved webhook URL: rejects invisible/bidi/control/lone-surrogate characters
// before delegating public-https validation to `mcpWakeUrlProblem`.
export function webhookUrlProblem(raw: string): string | null {
  if (typeof raw !== 'string') return 'not a URL';
  if (HAS_UNSAFE_URL_CHARS_RE.test(raw)) return 'unsafe characters';
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  return mcpWakeUrlProblem(trimmed);
}

// Formats an optional ISO timestamp safely, returning null on invalid dates, calendar overflow, or formatter throws.
export function formatHookTimestamp(
  value: string | null | undefined,
  formatDateTime: (raw: string) => string,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const isoDateMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt\s]|$)/.exec(trimmed);
  if (isoDateMatch) {
    const year = Number(isoDateMatch[1]);
    const month = Number(isoDateMatch[2]);
    const day = Number(isoDateMatch[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
      return null;
    }
  }
  if (!Number.isFinite(Date.parse(trimmed))) return null;
  try {
    const formatted = formatDateTime(trimmed);
    if (typeof formatted !== 'string' || formatted.trim() === '' || formatted === 'Invalid Date') return null;
    return formatted;
  } catch {
    return null;
  }
}

// Clamps consecutiveFailures to a safe non-negative integer so NaN, Infinity, negatives, or floats never render oddly.
export function safeConsecutiveFailures(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  const floored = Math.floor(value);
  return floored > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : floored;
}

// Extracts a stable org identity key from `org.get` data (`orgId`, `id`, or `slug`), returning null when absent.
export function resolveOrgIdentityKey(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as { orgId?: unknown; id?: unknown; slug?: unknown };
  for (const candidate of [record.orgId, record.id, record.slug]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate.trim();
    }
  }
  return null;
}

type HookMutationOp = 'save' | 'pause' | 'rotate' | 'test' | 'clear' | 'flip';

interface MutationFence {
  orgEpoch: number;
  orgKey: string | null;
  seq: number;
}

const COPY_FEEDBACK_MS = 3_000;

export function MeetingHookCard() {
  const t = useTranslations('meetings.hook');
  const locale = useLocale();
  const f = useFormat();
  const urlErrorId = useId();
  const formId = useId();
  const fieldIdPrefix = useId();
  const query = useQuery(orpc.meetings.hook.get.queryOptions({ input: {} }));
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const orgKey = resolveOrgIdentityKey(orgQuery.data);
  const isOwner = orgQuery.data?.role === 'owner';
  const view = query.data?.hook ?? null;
  const switchOn = query.data?.switchOn ?? false;
  const sealing = query.data?.sealing ?? true;
  const [activeOrgKey, setActiveOrgKey] = useState<string | null>(orgKey);
  const [open, setOpen] = useState(false);
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [fields, setFields] = useState<readonly MeetingHookField[] | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [secretCopyStatus, setSecretCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [sampleCopyStatus, setSampleCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [pendingOp, setPendingOp] = useState<HookMutationOp | null>(null);
  const [testQueued, setTestQueued] = useState(false);
  const [mutationError, setMutationError] = useState<unknown>(null);

  const mountedRef = useRef(true);
  const prevOrgKeyRef = useRef<string | null>(orgKey);
  const currentOrgKeyRef = useRef<string | null>(orgKey);
  currentOrgKeyRef.current = orgKey;
  const orgEpochRef = useRef(0);
  const mutationBusyRef = useRef(false);
  const mutationSeqRef = useRef(0);
  const activeMutationSeqRef = useRef<number | null>(null);
  const pendingFenceRef = useRef<MutationFence | null>(null);
  const secretCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sampleCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const secretCopyEpochRef = useRef(0);
  const sampleCopyEpochRef = useRef(0);
  const clearCancelRef = useRef<HTMLButtonElement>(null);
  const clearTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreClearFocusRef = useRef(false);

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

  const isFenceActive = (fence: MutationFence | undefined): boolean =>
    fence !== undefined &&
    fence.orgEpoch === orgEpochRef.current &&
    fence.orgKey === currentOrgKeyRef.current;

  const captureFence = (): MutationFence => {
    const fence = pendingFenceRef.current;
    pendingFenceRef.current = null;
    if (fence) return fence;
    const seq = mutationSeqRef.current + 1;
    mutationSeqRef.current = seq;
    return { orgEpoch: orgEpochRef.current, orgKey: currentOrgKeyRef.current, seq };
  };

  const releaseFence = (fence: MutationFence | undefined) => {
    if (fence && activeMutationSeqRef.current === fence.seq) {
      activeMutationSeqRef.current = null;
      mutationBusyRef.current = false;
      if (mountedRef.current) setPendingOp(null);
    }
  };

  const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.meetings.hook.key() });
  const test = useMutation(
    orpc.meetings.hook.test.mutationOptions({
      onMutate: captureFence,
      onSuccess: (_data, _vars, fence) => {
        if (!mountedRef.current || !isFenceActive(fence)) return;
        setTestQueued(true);
        setMutationError(null);
        refresh();
      },
      onError: (err, _vars, fence) => {
        if (!mountedRef.current || !isFenceActive(fence)) return;
        setTestQueued(false);
        setMutationError(err);
        refresh();
      },
      onSettled: (_data, _err, _vars, fence) => {
        releaseFence(fence);
      },
    }),
  );
  const save = useMutation(
    orpc.meetings.hook.set.mutationOptions({
      onMutate: captureFence,
      onSuccess: (r: MeetingHookWithSecret, _vars, fence) => {
        if (!mountedRef.current || !isFenceActive(fence)) return;
        setUrlDraft(null);
        setFields(null);
        restoreClearFocusRef.current = false;
        setConfirmClear(false);
        setTestQueued(false);
        setMutationError(null);
        if (!test.isPending) test.reset();
        if (r.secret) {
          resetSecretCopy();
          setSecret(r.secret);
        }
        refresh();
      },
      onError: (err, _vars, fence) => {
        if (!mountedRef.current || !isFenceActive(fence)) return;
        setMutationError(err);
        refresh();
      },
      onSettled: (_data, _err, _vars, fence) => {
        releaseFence(fence);
      },
    }),
  );
  const rotate = useMutation(
    orpc.meetings.hook.rotateSecret.mutationOptions({
      onMutate: captureFence,
      onSuccess: (r: MeetingHookWithSecret, _vars, fence) => {
        if (!mountedRef.current || !isFenceActive(fence)) return;
        restoreClearFocusRef.current = false;
        setConfirmClear(false);
        setMutationError(null);
        if (r.secret) {
          resetSecretCopy();
          setSecret(r.secret);
        }
        refresh();
      },
      onError: (err, _vars, fence) => {
        if (!mountedRef.current || !isFenceActive(fence)) return;
        setMutationError(err);
        refresh();
      },
      onSettled: (_data, _err, _vars, fence) => {
        releaseFence(fence);
      },
    }),
  );
  const flip = useMutation(
    orpc.meetings.hook.switch.mutationOptions({
      onMutate: captureFence,
      onSuccess: (_data, _vars, fence) => {
        if (!mountedRef.current || !isFenceActive(fence)) return;
        restoreClearFocusRef.current = false;
        setConfirmClear(false);
        resetSecretCopy();
        resetSampleCopy();
        setSecret(null);
        setUrlDraft(null);
        setFields(null);
        setTestQueued(false);
        setMutationError(null);
        if (!test.isPending) test.reset();
        refresh();
      },
      onError: (err, _vars, fence) => {
        if (!mountedRef.current || !isFenceActive(fence)) return;
        setMutationError(err);
        refresh();
      },
      onSettled: (_data, _err, _vars, fence) => {
        releaseFence(fence);
      },
    }),
  );
  const clear = useMutation(
    orpc.meetings.hook.clear.mutationOptions({
      onMutate: captureFence,
      onSuccess: (_data, _vars, fence) => {
        if (!mountedRef.current || !isFenceActive(fence)) return;
        restoreClearFocusRef.current = false;
        setConfirmClear(false);
        resetSecretCopy();
        resetSampleCopy();
        setSecret(null);
        setUrlDraft(null);
        setFields(null);
        setTestQueued(false);
        setMutationError(null);
        if (!test.isPending) test.reset();
        refresh();
      },
      onError: (err, _vars, fence) => {
        if (!mountedRef.current || !isFenceActive(fence)) return;
        setMutationError(err);
        refresh();
      },
      onSettled: (_data, _err, _vars, fence) => {
        releaseFence(fence);
      },
    }),
  );

  const resetOtherMutations = () => {
    if (!save.isPending) save.reset();
    if (!rotate.isPending) rotate.reset();
    if (!clear.isPending) clear.reset();
    if (!test.isPending) test.reset();
    if (!flip.isPending) flip.reset();
  };

  const resetOtherMutationsRef = useRef(resetOtherMutations);
  resetOtherMutationsRef.current = resetOtherMutations;

  useEffect(() => {
    if (prevOrgKeyRef.current === orgKey) return;
    prevOrgKeyRef.current = orgKey;
    orgEpochRef.current += 1;
    mutationBusyRef.current = false;
    activeMutationSeqRef.current = null;
    pendingFenceRef.current = null;
    restoreClearFocusRef.current = false;
    resetSecretCopy();
    resetSampleCopy();
    setSecret(null);
    setUrlDraft(null);
    setFields(null);
    setOpen(false);
    setConfirmClear(false);
    setPendingOp(null);
    setTestQueued(false);
    setMutationError(null);
    resetOtherMutationsRef.current();
    setActiveOrgKey(orgKey);
  }, [orgKey]);

  const isOrgSwitching = activeOrgKey !== orgKey;
  const activeOpen = isOrgSwitching ? false : open;
  const activeUrlDraft = isOrgSwitching ? null : urlDraft;
  const activeFields = isOrgSwitching ? null : fields;
  const activeSecret = isOrgSwitching ? null : secret;
  const activeConfirmClear = isOrgSwitching ? false : confirmClear;
  const activeSecretCopyStatus = isOrgSwitching ? 'idle' : secretCopyStatus;
  const activeSampleCopyStatus = isOrgSwitching ? 'idle' : sampleCopyStatus;
  const activePendingOp = isOrgSwitching ? null : pendingOp;
  const activeTestQueued = isOrgSwitching ? false : testQueued;
  const activeMutationError = isOrgSwitching ? null : mutationError;

  const isSaving = activePendingOp === 'save';
  const isPausing = activePendingOp === 'pause';
  const isRotating = activePendingOp === 'rotate';
  const isTesting = activePendingOp === 'test';
  const isClearing = activePendingOp === 'clear';
  const isFlipping = activePendingOp === 'flip';
  const anyMutationPending = activePendingOp !== null;

  const cancelConfirmClear = () => {
    if (isClearing || mutationBusyRef.current) return;
    restoreClearFocusRef.current = true;
    setConfirmClear(false);
  };

  const cancelConfirmClearRef = useRef(cancelConfirmClear);
  cancelConfirmClearRef.current = cancelConfirmClear;

  useEffect(() => {
    if (activeConfirmClear) {
      clearCancelRef.current?.focus();
    } else if (restoreClearFocusRef.current) {
      restoreClearFocusRef.current = false;
      clearTriggerRef.current?.focus();
    }
  }, [activeConfirmClear, switchOn]);

  useEffect(() => {
    if (!activeConfirmClear) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !isClearing && !mutationBusyRef.current) {
        event.preventDefault();
        event.stopPropagation();
        cancelConfirmClearRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeConfirmClear, isClearing]);

  if (query.isPending) return null;
  const shownUrl = activeUrlDraft ?? view?.url ?? '';
  const shownFields = activeFields ?? view?.fields ?? [];
  const fieldCounts = countWebhookPayloadFields(shownFields);
  const urlProblem = webhookUrlProblem(shownUrl);
  const canSave = switchOn && sealing && shownUrl.trim() !== '' && urlProblem === null && !anyMutationPending;
  const savedUrlValid = view !== null && view.url.trim() !== '' && webhookUrlProblem(view.url) === null;
  const canPause = switchOn && sealing && view !== null && view.enabled && savedUrlValid && !anyMutationPending;
  const formattedLastDeliveryAt = formatHookTimestamp(view?.lastDeliveryAt, (raw) => f.dateTime(raw));
  const formattedPreviousUntil = formatHookTimestamp(view?.previousUntil, (raw) => f.dateTime(raw));
  const consecutiveFailures = view ? safeConsecutiveFailures(view.consecutiveFailures) : 0;

  const beginMutation = (op: HookMutationOp): boolean => {
    if (mutationBusyRef.current || anyMutationPending) return false;
    const seq = mutationSeqRef.current + 1;
    mutationSeqRef.current = seq;
    mutationBusyRef.current = true;
    activeMutationSeqRef.current = seq;
    pendingFenceRef.current = {
      orgEpoch: orgEpochRef.current,
      orgKey: currentOrgKeyRef.current,
      seq,
    };
    resetOtherMutations();
    setMutationError(null);
    setTestQueued(false);
    setPendingOp(op);
    return true;
  };

  const submitSave = () => {
    if (!canSave || !beginMutation('save')) return;
    restoreClearFocusRef.current = false;
    setConfirmClear(false);
    save.mutate({ url: shownUrl.trim(), fields: [...shownFields], enabled: true });
  };

  const submitPause = () => {
    if (!view || !canPause || !beginMutation('pause')) return;
    restoreClearFocusRef.current = false;
    setConfirmClear(false);
    save.mutate(resolveWebhookPausePayload(view));
  };

  const submitRotate = () => {
    if (!sealing || !beginMutation('rotate')) return;
    restoreClearFocusRef.current = false;
    setConfirmClear(false);
    rotate.mutate({});
  };

  const submitTest = () => {
    if (!beginMutation('test')) return;
    restoreClearFocusRef.current = false;
    setConfirmClear(false);
    test.mutate({});
  };

  const submitClear = () => {
    if (!beginMutation('clear')) return;
    clear.mutate({});
  };

  const submitFlip = () => {
    if (!beginMutation('flip')) return;
    restoreClearFocusRef.current = false;
    setConfirmClear(false);
    flip.mutate({ on: !switchOn });
  };

  const openConfirmClear = () => {
    if (mutationBusyRef.current || anyMutationPending) return;
    restoreClearFocusRef.current = false;
    setConfirmClear(true);
  };

  const toggleField = (field: MeetingHookField, on: boolean) => {
    if (activeTestQueued || test.isSuccess || test.error) {
      if (activeMutationError === test.error) setMutationError(null);
      setTestQueued(false);
      if (!test.isPending) test.reset();
    }
    resetSampleCopy();
    setFields(MEETING_HOOK_FIELDS.filter((x) => (x === field ? on : shownFields.includes(x))));
  };

  const toggleOpen = () => {
    const next = !activeOpen;
    restoreClearFocusRef.current = false;
    setConfirmClear(false);
    if (activeMutationError === test.error) setMutationError(null);
    setTestQueued(false);
    if (!test.isPending) test.reset();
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
    if (!activeSecret) return;
    const copyEpoch = ++secretCopyEpochRef.current;
    const orgEpoch = orgEpochRef.current;
    const capturedOrgKey = currentOrgKeyRef.current;
    clearSecretCopyTimer();
    let ok = false;
    try {
      ok = (await copyIntegrationText(activeSecret)) === true;
    } catch {
      ok = false;
    }
    if (
      !mountedRef.current ||
      secretCopyEpochRef.current !== copyEpoch ||
      orgEpochRef.current !== orgEpoch ||
      currentOrgKeyRef.current !== capturedOrgKey
    ) {
      return;
    }
    setSecretCopyStatus(ok ? 'copied' : 'failed');
    secretCopyTimerRef.current = setTimeout(() => {
      if (
        !mountedRef.current ||
        secretCopyEpochRef.current !== copyEpoch ||
        orgEpochRef.current !== orgEpoch ||
        currentOrgKeyRef.current !== capturedOrgKey
      ) {
        return;
      }
      setSecretCopyStatus('idle');
      secretCopyTimerRef.current = null;
    }, COPY_FEEDBACK_MS);
  };

  const handleCopySampleJson = async () => {
    const copyEpoch = ++sampleCopyEpochRef.current;
    const orgEpoch = orgEpochRef.current;
    const capturedOrgKey = currentOrgKeyRef.current;
    clearSampleCopyTimer();
    let ok = false;
    try {
      ok = (await copyIntegrationText(formatWebhookSampleJson(shownFields, locale))) === true;
    } catch {
      ok = false;
    }
    if (
      !mountedRef.current ||
      sampleCopyEpochRef.current !== copyEpoch ||
      orgEpochRef.current !== orgEpoch ||
      currentOrgKeyRef.current !== capturedOrgKey
    ) {
      return;
    }
    setSampleCopyStatus(ok ? 'copied' : 'failed');
    sampleCopyTimerRef.current = setTimeout(() => {
      if (
        !mountedRef.current ||
        sampleCopyEpochRef.current !== copyEpoch ||
        orgEpochRef.current !== orgEpoch ||
        currentOrgKeyRef.current !== capturedOrgKey
      ) {
        return;
      }
      setSampleCopyStatus('idle');
      sampleCopyTimerRef.current = null;
    }, COPY_FEEDBACK_MS);
  };

  const handleConfirmEscape = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && !event.nativeEvent?.isComposing && !isClearing && !mutationBusyRef.current) {
      event.preventDefault();
      event.stopPropagation();
      cancelConfirmClear();
    }
  };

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
              type="button"
              className="max-md:min-h-11"
              loading={isFlipping}
              disabled={anyMutationPending}
              onClick={submitFlip}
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
              <div className="flex flex-wrap items-center gap-2 text-subtle-foreground" data-testid="meeting-hook-saved">
                <span>{t('savedWhileOff', { host: hostOf(view.url) })}</span>
                {activeConfirmClear ? (
                  <div
                    key="confirm-clear"
                    className="flex flex-wrap gap-2"
                    role="alertdialog"
                    aria-label={t('confirmClear')}
                    onKeyDown={handleConfirmEscape}
                  >
                    <Button
                      size="sm"
                      variant="destructive"
                      type="button"
                      className="max-md:min-h-11"
                      loading={isClearing}
                      disabled={anyMutationPending}
                      onClick={submitClear}
                    >
                      {t('clear')}
                    </Button>
                    <Button
                      ref={clearCancelRef}
                      size="sm"
                      variant="outline"
                      type="button"
                      className="max-md:min-h-11"
                      disabled={anyMutationPending}
                      onClick={cancelConfirmClear}
                    >
                      {t('cancel')}
                    </Button>
                  </div>
                ) : (
                  <Button
                    key="clear-trigger"
                    ref={clearTriggerRef}
                    size="sm"
                    variant="outline"
                    type="button"
                    className="max-md:min-h-11"
                    disabled={anyMutationPending}
                    onClick={openConfirmClear}
                  >
                    {t('clear')}
                  </Button>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <p className="rounded-md border border-border p-2 text-foreground" data-testid="meeting-hook-warning">
              {t('outside')}
            </p>
            <div className="flex flex-wrap items-center gap-2 text-subtle-foreground">
              {!view && <span>{t('notSet')}</span>}
              {view && view.enabled && <Badge>{t('on')}</Badge>}
              {view && !view.enabled && <Badge variant="destructive">{view.pausedReason === 'failing' ? t('pausedFailing') : t('off')}</Badge>}
              {formattedLastDeliveryAt && (
                <span>{t(view?.lastStatus === 'failed' ? 'lastFailed' : 'lastSent', { at: formattedLastDeliveryAt })}</span>
              )}
              <Button
                size="sm"
                variant="outline"
                type="button"
                className="max-md:min-h-11"
                aria-expanded={activeOpen}
                aria-controls={formId}
                onClick={toggleOpen}
              >
                {activeOpen ? t('close') : view ? t('edit') : t('set')}
              </Button>
            </div>
            {view && view.enabled && consecutiveFailures > 0 && (
              <p className="text-destructive">{t('failing', { count: consecutiveFailures })}</p>
            )}
            {activeSecret && (
              <div className="space-y-2 rounded-md border border-border p-2" data-testid="meeting-hook-secret">
                <p className="font-medium text-foreground">{t('secretOnce')}</p>
                <code className="block break-all rounded bg-muted px-2 py-1 text-foreground">{activeSecret}</code>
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
                  {activeSecretCopyStatus === 'copied'
                    ? t('workbench.secretCopied')
                    : activeSecretCopyStatus === 'failed'
                      ? t('workbench.copyFailed')
                      : ''}
                </p>
              </div>
            )}
            {activeTestQueued && (
              <p role="status" aria-live="polite" className="text-subtle-foreground">
                {t('testQueued')}
              </p>
            )}
            {formattedPreviousUntil && <p className="text-subtle-foreground">{t('overlap', { at: formattedPreviousUntil })}</p>}
            <div id={formId} hidden={!activeOpen}>
              {activeOpen && (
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
                        if (activeTestQueued || test.isSuccess || test.error) {
                          if (activeMutationError === test.error) setMutationError(null);
                          setTestQueued(false);
                          if (!test.isPending) test.reset();
                        }
                        setUrlDraft(e.target.value);
                      }}
                    />
                  </label>
                  {urlProblem && <ErrorText id={urlErrorId}>{t('urlRule')}</ErrorText>}
                  <fieldset className="space-y-1">
                    <legend className="text-foreground">{t('fieldsLegend')}</legend>
                    <p className="text-xs text-subtle-foreground">{t('alwaysSent')}</p>
                    {MEETING_HOOK_FIELDS.map((field) => {
                      const checkboxId = `${fieldIdPrefix}-${field}`;
                      return (
                        <div key={field} className="flex items-center gap-2">
                          <Checkbox
                            id={checkboxId}
                            checked={shownFields.includes(field)}
                            onCheckedChange={(on) => toggleField(field, on === true)}
                          />
                          <label htmlFor={checkboxId} className="flex cursor-pointer items-center text-foreground max-md:min-h-11">
                            {t(`field.${field}`)}
                          </label>
                        </div>
                      );
                    })}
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
                      {activeSampleCopyStatus === 'copied'
                        ? t('workbench.sampleCopied')
                        : activeSampleCopyStatus === 'failed'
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
                        loading={isRotating}
                        disabled={anyMutationPending || !sealing}
                        onClick={submitRotate}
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
                        loading={isTesting}
                        disabled={anyMutationPending}
                        onClick={submitTest}
                      >
                        {t('test')}
                      </Button>
                    )}
                    {view &&
                      (activeConfirmClear ? (
                        <div
                          key="confirm-clear"
                          className="flex flex-wrap gap-2"
                          role="alertdialog"
                          aria-label={t('confirmClear')}
                          onKeyDown={handleConfirmEscape}
                        >
                          <Button
                            size="sm"
                            variant="destructive"
                            type="button"
                            className="max-md:min-h-11"
                            loading={isClearing}
                            disabled={anyMutationPending}
                            onClick={submitClear}
                          >
                            {t('clear')}
                          </Button>
                          <Button
                            ref={clearCancelRef}
                            size="sm"
                            variant="outline"
                            type="button"
                            className="max-md:min-h-11"
                            disabled={anyMutationPending}
                            onClick={cancelConfirmClear}
                          >
                            {t('cancel')}
                          </Button>
                        </div>
                      ) : (
                        <Button
                          key="clear-trigger"
                          ref={clearTriggerRef}
                          size="sm"
                          variant="outline"
                          type="button"
                          className="max-md:min-h-11"
                          disabled={anyMutationPending}
                          onClick={openConfirmClear}
                        >
                          {t('clear')}
                        </Button>
                      ))}
                  </div>
                  {view && <p className="text-xs text-subtle-foreground">{t('secretHint', { hint: view.secretHint })}</p>}
                </form>
              )}
            </div>
          </div>
        )}
        {activeMutationError ? <ErrorText>{errorMessage(activeMutationError)}</ErrorText> : null}
      </CardContent>
    </Card>
  );
}
