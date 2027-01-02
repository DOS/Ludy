// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency Vertex AI Gemini REST client (with optional Google AI Studio fallback
// and offline dry-run mock transport) using runtime env vars only (issue #14474).
// Note: No model ID literals appear in this source file (enforced by tools/test/model-ids.test.ts).
import type { BuiltPrompt } from './rubric.ts';
import {
  MAX_MODEL_RESPONSE_BYTES,
  parseJsonFromModelText,
  validateCriticResponse,
  type CriticResponse,
  type RunMode,
  type ScreenCapture,
} from './schema.ts';

export interface GeminiClientConfig {
  readonly mode: RunMode;
  readonly model: string;
  readonly project?: string;
  readonly location?: string;
  readonly accessToken?: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly retryDelayMs?: number;
  readonly maxAttempts?: number;
  readonly maxOutputTokens?: number;
  readonly onAttempt?: () => void;
  readonly fetchImpl?: typeof fetch;
}

export class TaintedModelOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaintedModelOutputError';
  }
}

export interface VertexEndpoint {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_RETRY_DELAY_MS = 750;
const MAX_RETRY_AFTER_MS = 2_000;
const PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,62}$/;
const LOCATION_PATTERN = /^[a-z0-9-]+$/;
const MODEL_PATTERN = /^[a-z0-9._-]+$/i;

function assertSafeIdentifier(value: string | undefined, pattern: RegExp, label: string): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || !pattern.test(trimmed)) {
    throw new Error(`Invalid or missing ${label}`);
  }
  return trimmed;
}

export function buildVertexEndpoint(config: {
  readonly project: string;
  readonly location: string;
  readonly model: string;
  readonly accessToken: string;
}): VertexEndpoint {
  const project = assertSafeIdentifier(config.project, PROJECT_PATTERN, 'GOOGLE_CLOUD_PROJECT');
  const location = assertSafeIdentifier(config.location, LOCATION_PATTERN, 'GOOGLE_CLOUD_LOCATION');
  const model = assertSafeIdentifier(config.model, MODEL_PATTERN, 'GEMINI_MODEL');
  const accessToken = config.accessToken.trim();
  if (!accessToken) {
    throw new Error('Invalid or missing GOOGLE_ACCESS_TOKEN');
  }
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  const url =
    `https://${host}/v1/projects/${encodeURIComponent(project)}` +
    `/locations/${encodeURIComponent(location)}` +
    `/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
  return {
    url,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${accessToken}`,
    },
  };
}

export function buildStudioEndpoint(config: {
  readonly model: string;
  readonly apiKey: string;
}): VertexEndpoint {
  const model = assertSafeIdentifier(config.model, MODEL_PATTERN, 'GEMINI_MODEL');
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new Error('Invalid or missing GEMINI_API_KEY / GOOGLE_GENAI_API_KEY');
  }
  return {
    url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    },
  };
}

export function buildGenerateContentPayload(
  prompt: BuiltPrompt,
  screenshotBase64?: string,
  maxOutputTokens = 16384,
): Record<string, unknown> {
  const userParts: Record<string, unknown>[] = [{ text: prompt.userPrompt }];
  if (screenshotBase64 && screenshotBase64.trim().length > 0) {
    userParts.push({
      inlineData: {
        mimeType: 'image/png',
        data: screenshotBase64.trim(),
      },
    });
  }
  return {
    systemInstruction: {
      parts: [{ text: prompt.systemPrompt }],
    },
    contents: [
      {
        role: 'user',
        parts: userParts,
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.1,
      maxOutputTokens,
    },
  };
}

export function redactSecrets(message: string, secrets: readonly (string | undefined)[]): string {
  let out = message;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) {
      out = out.split(trimmed).join('[REDACTED]');
    }
  }
  return out;
}

export function resolveConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly dryRun: boolean; readonly modelOverride?: string },
): GeminiClientConfig {
  const model = (options.modelOverride ?? env.GEMINI_MODEL ?? '').trim();
  if (options.dryRun) {
    return {
      mode: 'dry-run',
      model: model || 'dry-run-mock',
    };
  }
  if (!model) {
    throw new Error('GEMINI_MODEL (or --model) is required when not running with --dry-run');
  }
  const project = env.GOOGLE_CLOUD_PROJECT?.trim();
  const location = env.GOOGLE_CLOUD_LOCATION?.trim() || 'global';
  const accessToken = env.GOOGLE_ACCESS_TOKEN?.trim();
  if (project && accessToken) {
    return {
      mode: 'vertex',
      model,
      project,
      location,
      accessToken,
    };
  }
  const apiKey = env.GEMINI_API_KEY?.trim() || env.GOOGLE_GENAI_API_KEY?.trim() || '';
  if (apiKey) {
    return {
      mode: 'studio',
      model,
      apiKey,
    };
  }
  throw new Error(
    'Missing credentials: set GOOGLE_CLOUD_PROJECT + GOOGLE_ACCESS_TOKEN (Vertex AI), or GEMINI_API_KEY / GOOGLE_GENAI_API_KEY (AI Studio), or pass --dry-run',
  );
}

export function buildDryRunCriticResponse(capture: ScreenCapture): CriticResponse {
  const viewport = `${capture.viewport.width}x${capture.viewport.height}`;
  return {
    summary: `Dry-run offline critique completed for ${capture.screen} (${viewport}, ${capture.theme}).`,
    findings: [],
  };
}

function parseRetryAfterMs(headerValue: string | null, fallbackMs: number): number {
  if (!headerValue) return fallbackMs;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
  }
  return fallbackMs;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function extractCandidateText(envelope: unknown): string {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Malformed Gemini response envelope: expected object');
  }
  const candidates = (envelope as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error('Malformed Gemini response envelope: missing candidates');
  }
  const first = candidates[0];
  if (!first || typeof first !== 'object') {
    throw new Error('Malformed Gemini response envelope: invalid candidate');
  }
  const finishReason = (first as { finishReason?: unknown }).finishReason;
  if (typeof finishReason === 'string' && finishReason !== 'STOP' && finishReason !== 'FINISH_REASON_UNSPECIFIED') {
    if (finishReason === 'MAX_TOKENS') {
      throw new Error('Gemini output truncated (finishReason=MAX_TOKENS); increase maxOutputTokens');
    }
    throw new Error(`Gemini response stopped early (finishReason=${finishReason})`);
  }
  const content = (first as { content?: unknown }).content;
  if (!content || typeof content !== 'object') {
    throw new Error('Malformed Gemini response envelope: missing candidate content');
  }
  const parts = (content as { parts?: unknown }).parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new Error('Malformed Gemini response envelope: missing content parts');
  }
  const texts: string[] = [];
  for (const part of parts) {
    if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
      texts.push((part as { text: string }).text);
    }
  }
  const combined = texts.join('\n').trim();
  if (!combined) {
    throw new Error('Malformed Gemini response envelope: empty text parts');
  }
  return combined;
}

export async function invokeGeminiJson(
  config: GeminiClientConfig,
  prompt: BuiltPrompt,
  screenshotBase64?: string,
): Promise<unknown> {
  if (config.mode === 'dry-run') {
    throw new Error('invokeGeminiJson cannot execute HTTP requests in dry-run mode');
  }

  const endpoint =
    config.mode === 'vertex'
      ? buildVertexEndpoint({
          project: config.project ?? '',
          location: config.location ?? 'global',
          model: config.model,
          accessToken: config.accessToken ?? '',
        })
      : buildStudioEndpoint({
          model: config.model,
          apiKey: config.apiKey ?? '',
        });

  const secrets = [config.accessToken, config.apiKey];
  const fetchFn = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const maxAttempts = Math.max(0, Math.min(2, config.maxAttempts ?? 2));
  if (maxAttempts === 0) {
    throw new Error('Gemini request skipped: attempt budget exhausted');
  }
  const body = JSON.stringify(
    buildGenerateContentPayload(prompt, screenshotBase64, config.maxOutputTokens ?? 16384),
  );

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    config.onAttempt?.();
    let response: Response;
    try {
      response = await fetchFn(endpoint.url, {
        method: 'POST',
        headers: endpoint.headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (attempt + 1 < maxAttempts) {
        await sleep(retryDelayMs);
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(`Gemini request failed: ${msg}`, secrets));
    }

    if ((response.status === 429 || response.status === 503) && attempt + 1 < maxAttempts) {
      await response.body?.cancel().catch(() => {});
      await sleep(parseRetryAfterMs(response.headers.get('retry-after'), retryDelayMs));
      continue;
    }

    if (!response.ok) {
      let detail = '';
      try {
        detail = (await response.text()).slice(0, 500);
      } catch {
        detail = '';
      }
      throw new Error(
        redactSecrets(`Gemini HTTP ${response.status}${detail ? `: ${detail}` : ''}`, secrets),
      );
    }

    const rawBody = await response.text();
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_MODEL_RESPONSE_BYTES * 2) {
      throw new Error('Gemini HTTP response body exceeds safety limit');
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(rawBody) as unknown;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'invalid JSON';
      throw new Error(`Malformed Gemini HTTP JSON envelope: ${msg}`);
    }

    const text = extractCandidateText(envelope);
    const parsed = parseJsonFromModelText(text);
    if (!parsed.ok) {
      throw new TaintedModelOutputError(`Tainted Gemini output rejected: ${parsed.error}`);
    }
    return parsed.data;
  }

  throw new Error('Gemini request exhausted retry attempts');
}

export async function invokeGeminiCritic(
  config: GeminiClientConfig,
  prompt: BuiltPrompt,
  capture: ScreenCapture,
): Promise<CriticResponse> {
  if (config.mode === 'dry-run') {
    return buildDryRunCriticResponse(capture);
  }
  const raw = await invokeGeminiJson(config, prompt, capture.screenshotBase64);
  const validated = validateCriticResponse(raw);
  if (!validated.ok) {
    throw new Error(`Tainted Gemini output failed schema validation: ${validated.error}`);
  }
  return validated.data;
}
