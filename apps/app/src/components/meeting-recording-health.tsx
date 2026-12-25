// SPDX-License-Identifier: AGPL-3.0-only
// Pre-recording microphone test & online-call troubleshooting helper, live audio level meter & silence/muted
// watchdog, and upgraded interrupted-recording summary for /$slug/meetings/record (#12632).
// Self-contained VI/EN UI copy via useLocale(); works 100% with AI off; never auto-calls getUserMedia on mount.
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactNode } from 'react';
import { useLocale } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  RECORDING_HEALTH_COPY,
  SILENCE_WARNING_THRESHOLD_MS,
  computeRmsFromByteTimeDomain,
  computeRmsFromTimeDomain,
  createInitialLiveAudioHealthState,
  describeRecoverableRecording,
  dismissLiveAudioWarning,
  evaluateLiveAudioHealth,
  inspectStreamAudioTrack,
  normalizeAudioInputDevices,
  requestUserMediaWithAudioFallback,
  resolveRecordingHealthLocale,
  rmsToMeterPercent,
  smoothMeterPercent,
  stopMediaStreamTracks,
  type AudioInputOption,
  type LiveAudioHealthState,
  type LiveAudioWarningKind,
  type RecoverableRecordingMetaInput,
} from '../lib/meeting-recording-health.ts';
import { getRecorderSnapshot, subscribeRecorder, type RecorderPhase } from '../lib/recording-controller.ts';
import { MeetingLiveMarkersBar } from './meeting-live-markers.tsx';

function MicIcon({ className }: { className?: string | undefined }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </svg>
  );
}

function MicOffIcon({ className }: { className?: string | undefined }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="2" x2="22" y1="2" y2="22" />
      <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
      <path d="M5 10v2a7 7 0 0 0 12 5" />
      <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
      <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </svg>
  );
}

function VolumeIcon({ className }: { className?: string | undefined }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
    </svg>
  );
}

function ChevronRightIcon({ className }: { className?: string | undefined }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

function ExternalLinkIcon({ className }: { className?: string | undefined }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </svg>
  );
}

function AlertTriangleIcon({ className }: { className?: string | undefined }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <line x1="12" x2="12" y1="9" y2="13" />
      <line x1="12" x2="12.01" y1="17" y2="17" />
    </svg>
  );
}

type AudioContextConstructor = new () => AudioContext;

function getAudioContextConstructor(): AudioContextConstructor | null {
  const scope = globalThis as typeof globalThis & {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  const fromGlobal = typeof scope.AudioContext === 'function' ? scope.AudioContext : scope.webkitAudioContext;
  if (typeof fromGlobal === 'function') return fromGlobal;
  if (typeof window === 'undefined') return null;
  const win = window as Window & {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  const fromWindow = typeof win.AudioContext === 'function' ? win.AudioContext : win.webkitAudioContext;
  return typeof fromWindow === 'function' ? fromWindow : null;
}

interface AnalyserHandle {
  readRms: () => number | null;
  close: () => void;
}

function attachStreamAnalyser(stream: MediaStream): AnalyserHandle | null {
  const AudioCtx = getAudioContextConstructor();
  if (!AudioCtx) return null;
  let context: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  try {
    context = new AudioCtx();
    if (typeof context.createMediaStreamSource !== 'function' || typeof context.createAnalyser !== 'function') {
      void Promise.resolve(context.close?.()).catch(() => undefined);
      return null;
    }
    source = context.createMediaStreamSource(stream);
    analyser = context.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    if (typeof context.resume === 'function' && context.state === 'suspended') {
      void Promise.resolve(context.resume()).catch(() => undefined);
    }
  } catch {
    try {
      source?.disconnect();
    } catch {
      // Ignore disconnect errors during fallback cleanup.
    }
    try {
      void Promise.resolve(context?.close?.()).catch(() => undefined);
    } catch {
      // Ignore AudioContext close errors during fallback cleanup.
    }
    return null;
  }

  const binCount = typeof analyser.fftSize === 'number' && analyser.fftSize > 0 ? analyser.fftSize : 256;
  const floatBuffer = typeof analyser.getFloatTimeDomainData === 'function' ? new Float32Array(binCount) : null;
  const byteBuffer = typeof analyser.getByteTimeDomainData === 'function' ? new Uint8Array(binCount) : null;

  return {
    readRms: () => {
      if (!analyser) return null;
      // Ignore zero-filled samples while AudioContext is suspended/closed so autoplay restrictions never trigger false silence warnings.
      if (context && typeof context.state === 'string' && context.state !== 'running') {
        if (context.state === 'suspended' && typeof context.resume === 'function') {
          void Promise.resolve(context.resume()).catch(() => undefined);
        }
        return null;
      }
      try {
        if (floatBuffer && typeof analyser.getFloatTimeDomainData === 'function') {
          analyser.getFloatTimeDomainData(floatBuffer);
          return computeRmsFromTimeDomain(floatBuffer);
        }
        if (byteBuffer && typeof analyser.getByteTimeDomainData === 'function') {
          analyser.getByteTimeDomainData(byteBuffer);
          return computeRmsFromByteTimeDomain(byteBuffer);
        }
      } catch {
        return null;
      }
      return null;
    },
    close: () => {
      try {
        source?.disconnect();
      } catch {
        // Ignore disconnect errors during cleanup.
      }
      try {
        analyser?.disconnect();
      } catch {
        // Ignore analyser disconnect errors during cleanup.
      }
      try {
        void Promise.resolve(context?.close?.()).catch(() => undefined);
      } catch {
        // Ignore AudioContext close errors during cleanup.
      }
      source = null;
      analyser = null;
      context = null;
    },
  };
}

export interface MeetingPreRecordAudioCheckProps {
  slug: string;
  selectedDeviceId: string;
  onSelectDeviceId: (deviceId: string) => void;
  disabled?: boolean | undefined;
  unsupported?: boolean | undefined;
  stopProbeRef?: MutableRefObject<(() => void) | null> | undefined;
}

const PROBE_POLL_MS = 100;
const SIGNAL_DETECTED_PERCENT = 12;

export function MeetingPreRecordAudioCheck({
  slug,
  selectedDeviceId,
  onSelectDeviceId,
  disabled = false,
  unsupported = false,
  stopProbeRef,
}: MeetingPreRecordAudioCheckProps) {
  const locale = resolveRecordingHealthLocale(useLocale());
  const copy = RECORDING_HEALTH_COPY[locale];
  const deviceSelectId = useId();
  const helperTriggerId = useId();
  const helperPanelId = useId();

  const [testing, setTesting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [meterLevel, setMeterLevel] = useState(0);
  const [signalDetected, setSignalDetected] = useState(false);
  const [analyserAvailable, setAnalyserAvailable] = useState(true);
  const [devices, setDevices] = useState<AudioInputOption[]>([]);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [helperOpen, setHelperOpen] = useState(false);

  const mountedRef = useRef(true);
  const probeSeqRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const analyserRef = useRef<AnalyserHandle | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const smoothedRef = useRef(0);

  const stopProbe = useCallback(() => {
    probeSeqRef.current += 1;
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (analyserRef.current !== null) {
      analyserRef.current.close();
      analyserRef.current = null;
    }
    if (streamRef.current !== null) {
      stopMediaStreamTracks(streamRef.current);
      streamRef.current = null;
    }
    smoothedRef.current = 0;
    if (mountedRef.current) {
      setTesting(false);
      setStarting(false);
      setMeterLevel(0);
      setSignalDetected(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopProbe();
    };
  }, [stopProbe]);

  useEffect(() => {
    if (!stopProbeRef) return;
    stopProbeRef.current = stopProbe;
    return () => {
      if (stopProbeRef.current === stopProbe) stopProbeRef.current = null;
    };
  }, [stopProbe, stopProbeRef]);

  // Stop active probe and collapse troubleshooting disclosure cleanly when org changes or form locks.
  useEffect(() => {
    stopProbe();
    setProbeError(null);
    setHelperOpen(false);
  }, [slug, stopProbe]);

  useEffect(() => {
    if (disabled) stopProbe();
  }, [disabled, stopProbe]);

  const startProbe = useCallback(
    async (requestedDeviceId: string) => {
      stopProbe();
      if (disabled || unsupported || typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        if (mountedRef.current) setProbeError(copy.micCheckUnavailableError);
        return;
      }
      const seq = probeSeqRef.current;
      setProbeError(null);
      setStarting(true);

      let stream: MediaStream;
      try {
        stream = await requestUserMediaWithAudioFallback(
          (constraints) => navigator.mediaDevices.getUserMedia(constraints),
          { withVideo: false, audioDeviceId: requestedDeviceId || undefined },
        );
      } catch {
        if (!mountedRef.current || probeSeqRef.current !== seq) return;
        setStarting(false);
        setTesting(false);
        setProbeError(copy.micCheckDeniedError);
        return;
      }

      if (!mountedRef.current || probeSeqRef.current !== seq) {
        stopMediaStreamTracks(stream);
        return;
      }

      streamRef.current = stream;
      const analyser = attachStreamAnalyser(stream);
      analyserRef.current = analyser;
      setAnalyserAvailable(analyser !== null);
      setStarting(false);
      setTesting(true);
      setMeterLevel(0);
      setSignalDetected(false);
      smoothedRef.current = 0;

      if (analyser !== null) {
        const sampleOnce = () => {
          if (!mountedRef.current || probeSeqRef.current !== seq || analyserRef.current !== analyser) return;
          const rms = analyser.readRms();
          if (rms === null) return;
          const nextPercent = smoothMeterPercent(smoothedRef.current, rmsToMeterPercent(rms));
          smoothedRef.current = nextPercent;
          setMeterLevel(nextPercent);
          if (nextPercent >= SIGNAL_DETECTED_PERCENT) {
            setSignalDetected(true);
          }
        };
        sampleOnce();
        timerRef.current = setInterval(sampleOnce, PROBE_POLL_MS);
      }

      if (typeof navigator.mediaDevices.enumerateDevices === 'function') {
        try {
          const enumerated = await navigator.mediaDevices.enumerateDevices();
          if (!mountedRef.current || probeSeqRef.current !== seq) return;
          const normalized = normalizeAudioInputDevices(enumerated);
          if (normalized.length > 0) setDevices(normalized);
        } catch {
          // Device listing is optional; keep default microphone fallback working.
        }
      }
    },
    [copy.micCheckDeniedError, copy.micCheckUnavailableError, disabled, stopProbe, unsupported],
  );

  const handleToggleProbe = () => {
    if (testing || starting) {
      stopProbe();
    } else {
      void startProbe(selectedDeviceId);
    }
  };

  const handleDeviceChange = (nextDeviceId: string) => {
    onSelectDeviceId(nextDeviceId);
    if (testing || starting) {
      void startProbe(nextDeviceId);
    }
  };

  return (
    <div className="space-y-3">
      <div
        className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
        data-testid="record-mic-check"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <MicIcon className="size-4 shrink-0 text-muted-foreground" />
              <span>{copy.micCheckTitle}</span>
            </div>
            <p className="text-xs text-muted-foreground">{copy.micCheckSubtitle}</p>
          </div>
          <Button
            type="button"
            size="sm"
            variant={testing ? 'secondary' : 'outline'}
            className="shrink-0 max-md:min-h-11"
            disabled={disabled || unsupported}
            loading={starting}
            onClick={handleToggleProbe}
            data-testid="record-mic-check-toggle"
          >
            {starting ? copy.micCheckStarting : testing ? copy.micCheckStop : copy.micCheckStart}
          </Button>
        </div>

        {testing && (
          <div className="space-y-2" data-testid="record-mic-check-active">
            <div className="flex items-center gap-3">
              <VolumeIcon className="size-4 shrink-0 text-muted-foreground" />
              <div
                role="meter"
                aria-label={copy.micCheckMeterLabel}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={meterLevel}
                aria-valuetext={copy.micCheckMeterValue(meterLevel)}
                className="h-2.5 flex-1 overflow-hidden rounded-full bg-muted"
                data-testid="record-mic-check-meter"
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-75"
                  style={{ width: `${meterLevel}%` }}
                />
              </div>
              <span className="w-10 shrink-0 text-right font-mono text-xs tabular-nums text-muted-foreground">
                {meterLevel}%
              </span>
            </div>
            <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
              {!analyserAvailable
                ? copy.micCheckDegraded
                : signalDetected
                  ? copy.micCheckSignalDetected
                  : copy.micCheckListening}
            </p>
          </div>
        )}

        {devices.length > 0 && (
          <div className="min-w-0 space-y-1">
            <Label htmlFor={deviceSelectId} className="text-xs">
              {copy.micCheckDeviceLabel}
            </Label>
            <NativeSelect
              id={deviceSelectId}
              className="w-full min-w-0 max-md:min-h-11"
              value={selectedDeviceId}
              disabled={disabled}
              onChange={(event) => handleDeviceChange(event.target.value)}
              data-testid="record-mic-device-select"
            >
              <NativeSelectOption value="">{copy.micCheckDefaultDevice}</NativeSelectOption>
              {devices.map((device) => (
                <NativeSelectOption key={device.deviceId} value={device.deviceId}>
                  {device.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}

        {probeError !== null && (
          <p
            role="status"
            aria-live="polite"
            className="text-xs text-destructive"
            data-testid="record-mic-check-error"
          >
            {probeError}
          </p>
        )}
      </div>

      <div
        className="overflow-hidden rounded-lg border border-border bg-card"
        data-testid="record-tab-audio-helper"
      >
        <Button
          id={helperTriggerId}
          type="button"
          variant="ghost"
          className="h-auto min-h-11 w-full justify-between gap-2 rounded-none px-3 py-2.5 text-left font-normal hover:bg-muted/40"
          aria-expanded={helperOpen}
          aria-controls={helperPanelId}
          onClick={() => setHelperOpen((open) => !open)}
          data-testid="record-tab-audio-helper-toggle"
        >
          <span className="flex min-w-0 items-start gap-2">
            <ChevronRightIcon
              className={`mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform ${helperOpen ? 'rotate-90' : ''}`}
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs font-medium text-foreground">{copy.tabHelperTitle}</span>
              <span className="text-xs text-muted-foreground">{copy.tabHelperSummary}</span>
            </span>
          </span>
        </Button>
        {helperOpen && (
          <div
            id={helperPanelId}
            role="region"
            aria-labelledby={helperTriggerId}
            className="space-y-3 border-t border-border px-3 py-3 text-xs"
            data-testid="record-tab-audio-helper-content"
          >
            <p className="text-muted-foreground">{copy.tabHelperIntro}</p>
            <p className="text-muted-foreground">{copy.tabHelperExtensionGuide}</p>
            <div>
              <Link
                to="/$slug/settings/security"
                params={{ slug }}
                className="inline-flex items-center gap-1.5 font-medium text-primary hover:underline max-md:min-h-11"
                data-testid="record-tab-audio-security-link"
              >
                <span>{copy.tabHelperSecurityLink}</span>
                <ExternalLinkIcon className="size-3.5 shrink-0" />
              </Link>
            </div>
            <div className="space-y-1">
              <div className="font-medium text-foreground">{copy.tabHelperChecklistTitle}</div>
              <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
                {copy.tabHelperChecklist.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export interface MeetingLiveAudioWatchdogProps {
  phase: RecorderPhase;
  stream: MediaStream | null;
  headerContent?: ReactNode;
  pollIntervalMs?: number | undefined;
  silenceThresholdMs?: number | undefined;
  showLiveMarkers?: boolean | undefined;
}

const DEFAULT_WATCHDOG_POLL_MS = 250;

export function MeetingLiveAudioWatchdog({
  phase,
  stream,
  headerContent,
  pollIntervalMs = DEFAULT_WATCHDOG_POLL_MS,
  silenceThresholdMs = SILENCE_WARNING_THRESHOLD_MS,
  showLiveMarkers = true,
}: MeetingLiveAudioWatchdogProps) {
  const locale = resolveRecordingHealthLocale(useLocale());
  const copy = RECORDING_HEALTH_COPY[locale];

  const [meterLevel, setMeterLevel] = useState<number>(0);
  const [analyserActive, setAnalyserActive] = useState<boolean>(false);
  const [activeWarning, setActiveWarning] = useState<LiveAudioWarningKind | null>(null);

  const healthRef = useRef<LiveAudioHealthState>(createInitialLiveAudioHealthState());
  const smoothedRef = useRef<number>(0);
  const lastSampleAtRef = useRef<number>(0);

  useEffect(() => {
    if (phase !== 'recording') {
      healthRef.current = createInitialLiveAudioHealthState();
      smoothedRef.current = 0;
      lastSampleAtRef.current = 0;
      setMeterLevel(0);
      setAnalyserActive(false);
      setActiveWarning(null);
      return;
    }

    healthRef.current = createInitialLiveAudioHealthState();
    smoothedRef.current = 0;
    lastSampleAtRef.current = Date.now();
    setActiveWarning(null);

    const analyser = stream ? attachStreamAnalyser(stream) : null;
    setAnalyserActive(analyser !== null);

    const evaluateTick = (now: number) => {
      const deltaMs = lastSampleAtRef.current > 0 ? Math.max(0, now - lastSampleAtRef.current) : 0;
      lastSampleAtRef.current = now;
      const trackStatus = inspectStreamAudioTrack(stream);
      const rms = analyser ? analyser.readRms() : null;
      const evaluation = evaluateLiveAudioHealth(healthRef.current, {
        phase: 'recording',
        deltaMs,
        trackMuted: trackStatus.trackMuted,
        trackEnabled: trackStatus.trackEnabled,
        trackEnded: trackStatus.trackEnded,
        rms,
        thresholdMs: silenceThresholdMs,
      });
      healthRef.current = evaluation.state;
      setActiveWarning(evaluation.activeWarning);
      if (evaluation.meterPercent !== null) {
        const nextPercent = smoothMeterPercent(smoothedRef.current, evaluation.meterPercent);
        smoothedRef.current = nextPercent;
        setMeterLevel(nextPercent);
      } else {
        smoothedRef.current = 0;
        setMeterLevel(0);
      }
    };

    evaluateTick(Date.now());
    const interval = setInterval(() => evaluateTick(Date.now()), pollIntervalMs);

    const handleTrackEvent = () => evaluateTick(Date.now());
    const tracks: MediaStreamTrack[] = [];
    if (stream) {
      try {
        const raw =
          typeof stream.getAudioTracks === 'function'
            ? stream.getAudioTracks()
            : typeof stream.getTracks === 'function'
              ? stream.getTracks().filter((track) => track.kind === 'audio')
              : [];
        if (Array.isArray(raw)) {
          for (const track of raw) {
            if (typeof track.addEventListener === 'function') {
              track.addEventListener('mute', handleTrackEvent);
              track.addEventListener('unmute', handleTrackEvent);
              track.addEventListener('ended', handleTrackEvent);
              tracks.push(track);
            }
          }
        }
      } catch {
        // Ignore non-standard stream track implementations.
      }
    }

    return () => {
      clearInterval(interval);
      for (const track of tracks) {
        try {
          track.removeEventListener('mute', handleTrackEvent);
          track.removeEventListener('unmute', handleTrackEvent);
          track.removeEventListener('ended', handleTrackEvent);
        } catch {
          // Ignore track listener cleanup errors.
        }
      }
      analyser?.close();
    };
  }, [phase, pollIntervalMs, silenceThresholdMs, stream]);

  const handleDismiss = () => {
    healthRef.current = dismissLiveAudioWarning(healthRef.current);
    setActiveWarning(null);
  };

  const showMeter = phase === 'recording' || phase === 'paused';
  const recorder = useSyncExternalStore(subscribeRecorder, getRecorderSnapshot, getRecorderSnapshot);
  const shouldShowLiveMarkers =
    showLiveMarkers && showMeter && typeof recorder.meetingId === 'string' && recorder.meetingId.trim() !== '';
  const meterDisplayValue = phase === 'recording' ? meterLevel : 0;
  const meterValueText =
    phase === 'paused'
      ? copy.liveMeterPaused
      : analyserActive
        ? copy.liveMeterValue(meterDisplayValue)
        : copy.liveMeterActive;
  const warningCopy = activeWarning !== null ? copy.warnings[activeWarning] : null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        {headerContent}
        {showMeter && (
          <div className="flex items-center gap-2 rounded-full border border-border bg-muted/40 px-2.5 py-1">
            {activeWarning === 'muted' || activeWarning === 'ended' ? (
              <MicOffIcon className="size-3.5 shrink-0 text-destructive" />
            ) : (
              <MicIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <div
              role="meter"
              aria-label={copy.liveMeterLabel}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={meterDisplayValue}
              aria-valuetext={meterValueText}
              className="h-2 w-20 overflow-hidden rounded-full bg-muted"
              data-testid="live-audio-meter"
            >
              <div
                className={`h-full rounded-full transition-[width] duration-75 ${
                  activeWarning !== null ? 'bg-warning' : 'bg-primary'
                }`}
                style={{ width: `${meterDisplayValue}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {warningCopy !== null && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm"
          data-testid="live-audio-warning"
          data-warning-kind={activeWarning ?? undefined}
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-medium text-foreground">{warningCopy.title}</div>
              <p className="text-xs text-muted-foreground">{warningCopy.body}</p>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="shrink-0 max-md:min-h-11"
            onClick={handleDismiss}
            data-testid="live-audio-warning-dismiss"
          >
            {copy.warningDismiss}
          </Button>
        </div>
      )}

      {shouldShowLiveMarkers && <MeetingLiveMarkersBar />}
    </div>
  );
}

export interface RecoverableRecordingSummaryProps {
  meta: RecoverableRecordingMetaInput;
  durationLabel: string;
}

export function RecoverableRecordingSummary({ meta, durationLabel }: RecoverableRecordingSummaryProps) {
  const locale = resolveRecordingHealthLocale(useLocale());
  const copy = RECORDING_HEALTH_COPY[locale];
  const info = describeRecoverableRecording(meta, locale);
  const idSuffix = typeof meta.id === 'string' && meta.id !== '' ? meta.id : 'unknown';

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <Badge variant={info.reasonTone} data-testid={`record-recover-reason-${idSuffix}`}>
        {info.reasonLabel}
      </Badge>
      <Badge variant="outline" data-testid={`record-recover-kind-${idSuffix}`}>
        {info.kindLabel}
      </Badge>
      <span>{durationLabel}</span>
      {info.startedAtText !== null && (
        <span data-testid={`record-recover-time-${idSuffix}`}>
          {`${copy.recordedAtPrefix} ${info.startedAtText}`}
        </span>
      )}
    </div>
  );
}
