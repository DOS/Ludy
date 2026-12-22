// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency browser Web Speech API adapter for Mobile-First Voice-to-Task capture (#11627).
// Supports SpeechRecognition and webkitSpeechRecognition in vi-VN and en-US with live interim
// transcripts, explicit error classification, and clean disposal on unmount.

export type VoiceSpeechLocale = 'vi-VN' | 'en-US';

type VoiceSpeechErrorKind = 'permission_denied' | 'no_speech' | 'network' | 'error';

export type VoiceSpeechState =
  | 'idle'
  | 'listening'
  | 'unsupported'
  | VoiceSpeechErrorKind;

interface VoiceSpeechTranscriptUpdate {
  finalTranscript: string;
  interimTranscript: string;
  combinedTranscript: string;
}

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionResultListLike {
  readonly length: number;
  readonly [index: number]: SpeechRecognitionResultLike | undefined;
}

interface SpeechRecognitionEventLike {
  readonly resultIndex?: number | undefined;
  readonly results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike {
  readonly error?: string | undefined;
  readonly message?: string | undefined;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives?: number | undefined;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionConstructorLike = new () => SpeechRecognitionLike;

interface VoiceSpeechSessionOptions {
  lang: VoiceSpeechLocale;
  continuous?: boolean | undefined;
  interimResults?: boolean | undefined;
  initialTranscript?: string | undefined;
  windowRef?: unknown;
  onStateChange: (state: VoiceSpeechState) => void;
  onTranscript: (update: VoiceSpeechTranscriptUpdate) => void;
}

export interface VoiceSpeechSession {
  readonly isSupported: boolean;
  start: (seedTranscript?: string) => boolean;
  stop: () => void;
  abort: () => void;
  dispose: () => void;
}

/** Maps a UI locale ('vi' | 'en' | BCP-47) into the browser speech recognition locale. */
export function voiceSpeechLocaleFor(uiLocale: string | null | undefined): VoiceSpeechLocale {
  if (typeof uiLocale === 'string' && uiLocale.trim().toLowerCase().startsWith('en')) {
    return 'en-US';
  }
  return 'vi-VN';
}

/** Resolves SpeechRecognition or webkitSpeechRecognition safely across SSR and browsers. */
function getSpeechRecognitionConstructor(
  win?: unknown,
): SpeechRecognitionConstructorLike | null {
  const host = (win ?? (typeof window !== 'undefined' ? window : globalThis)) as
    | {
        SpeechRecognition?: unknown;
        webkitSpeechRecognition?: unknown;
      }
    | null
    | undefined;
  if (!host || typeof host !== 'object') return null;
  const ctor = host.SpeechRecognition ?? host.webkitSpeechRecognition;
  return typeof ctor === 'function' ? (ctor as SpeechRecognitionConstructorLike) : null;
}

/** True when the current browser runtime exposes Web Speech recognition. */
export function isVoiceSpeechSupported(win?: unknown): boolean {
  return getSpeechRecognitionConstructor(win) !== null;
}

/** Normalizes browser SpeechRecognitionErrorEvent codes into clean UI error states. */
export function mapSpeechRecognitionError(code: string | undefined): VoiceSpeechErrorKind {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
    case 'audio-capture':
      return 'permission_denied';
    case 'no-speech':
      return 'no_speech';
    case 'network':
      return 'network';
    default:
      return 'error';
  }
}

function joinSegments(prefix: string, suffix: string): string {
  const a = prefix.trim();
  const b = suffix.trim();
  if (!a) return b;
  if (!b) return a;
  return `${a} ${b}`;
}

/**
 * Creates a lifecycle-managed Web Speech recognition session with live interim transcripts
 * and unmount-safe handler cleanup.
 */
export function createVoiceSpeechSession(
  options: VoiceSpeechSessionOptions,
): VoiceSpeechSession {
  const ctor = getSpeechRecognitionConstructor(options.windowRef);
  let recognition: SpeechRecognitionLike | null = null;
  let disposed = false;
  let intentionalStop = false;
  let lastErrorState: VoiceSpeechErrorKind | null = null;
  let seedFinal = options.initialTranscript?.trim() ?? '';
  let committedFinal = seedFinal;

  const detachHandlers = (instance: SpeechRecognitionLike | null) => {
    if (!instance) return;
    instance.onstart = null;
    instance.onresult = null;
    instance.onerror = null;
    instance.onend = null;
  };

  const stopInternal = (mode: 'stop' | 'abort') => {
    intentionalStop = true;
    const current = recognition;
    if (!current) return;
    try {
      if (mode === 'abort') current.abort();
      else current.stop();
    } catch {
      // Ignore InvalidStateError when recognition already stopped.
    }
  };

  return {
    isSupported: ctor !== null,
    start(seedTranscript?: string): boolean {
      if (disposed) return false;
      if (!ctor) {
        options.onStateChange('unsupported');
        return false;
      }

      if (recognition) {
        detachHandlers(recognition);
        stopInternal('abort');
        recognition = null;
      }

      seedFinal = seedTranscript !== undefined ? seedTranscript.trim() : '';
      committedFinal = seedFinal;
      intentionalStop = false;
      lastErrorState = null;

      let instance: SpeechRecognitionLike;
      try {
        instance = new ctor();
      } catch {
        options.onStateChange('unsupported');
        return false;
      }

      instance.lang = options.lang;
      instance.continuous = options.continuous ?? true;
      instance.interimResults = options.interimResults ?? true;
      instance.maxAlternatives = 1;

      instance.onstart = () => {
        if (disposed || recognition !== instance) return;
        options.onStateChange('listening');
      };

      instance.onresult = (event: SpeechRecognitionEventLike) => {
        if (disposed || recognition !== instance) return;
        const results = event.results;
        let finalChunk = '';
        let interimChunk = '';
        for (let i = 0; i < results.length; i += 1) {
          const item = results[i];
          const alt = item?.[0];
          const piece = typeof alt?.transcript === 'string' ? alt.transcript.trim() : '';
          if (!piece) continue;
          if (item?.isFinal) {
            finalChunk = joinSegments(finalChunk, piece);
          } else {
            interimChunk = joinSegments(interimChunk, piece);
          }
        }
        committedFinal = joinSegments(seedFinal, finalChunk);
        const combinedTranscript = joinSegments(committedFinal, interimChunk);
        options.onTranscript({
          finalTranscript: committedFinal,
          interimTranscript: interimChunk,
          combinedTranscript,
        });
      };

      instance.onerror = (event: SpeechRecognitionErrorEventLike) => {
        if (disposed || recognition !== instance) return;
        if (intentionalStop && event.error === 'aborted') {
          return;
        }
        const mapped = mapSpeechRecognitionError(event.error);
        lastErrorState = mapped;
        options.onStateChange(mapped);
      };

      instance.onend = () => {
        if (disposed || recognition !== instance) return;
        detachHandlers(instance);
        recognition = null;
        if (lastErrorState === null) {
          options.onStateChange('idle');
        }
      };

      recognition = instance;
      try {
        instance.start();
        if (recognition === instance && !disposed && lastErrorState === null) {
          options.onStateChange('listening');
        }
        return true;
      } catch {
        detachHandlers(instance);
        recognition = null;
        lastErrorState = 'permission_denied';
        options.onStateChange('permission_denied');
        return false;
      }
    },
    stop() {
      stopInternal('stop');
    },
    abort() {
      stopInternal('abort');
      if (recognition) {
        detachHandlers(recognition);
        recognition = null;
      }
      if (!disposed) {
        options.onStateChange('idle');
      }
    },
    dispose() {
      disposed = true;
      const current = recognition;
      recognition = null;
      detachHandlers(current);
      if (current) {
        try {
          current.abort();
        } catch {
          // Ignore teardown errors on already-stopped recognition instances.
        }
      }
    },
  };
}
