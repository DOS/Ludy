// SPDX-License-Identifier: AGPL-3.0-only
// Worker for AI Creative Asset Studio (Wave K2, issue #13207):
// - Executes outside DB transactions; reads request source via system query `ads.creative.request_source`.
// - When `mode === 'ai'` and `writer` is configured, calls `AdsCreativeWriter.generate()` under `withAiScope`
//   (metered via `AiMeter` using decimal.js pricing).
// - When `mode === 'template'` OR AI is off/unconfigured (`writer === null`), falls back deterministically to
//   `generateDeterministicCreative()` with zero AI calls so the core works 100% with AI off.
// - Strictly validates tainted image bytes (`validateCreativeImageBytes` + `photoType`) before writing to
//   `BlobStore` + `kernel.file.ingest` (`source: 'social'`) and persisting via `Runtime.execute('ads.creative.request_record')`.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import {
  AiBudgetExhaustedError,
  CREATIVE_LIMITS,
  generateDeterministicCreative,
  validateCreativeImageBytes,
  withAiScope,
  type AdsCreativeGenerated,
  type AdsCreativeResult,
  type AdsCreativeWriter,
  type AiMeter,
} from '@ludy/agent';
import type { AdsCreativeRequestSource } from '@ludy/kernel-contract';
import { DomainError, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { photoType, storePhoto } from './image-ingest.ts';

const SYSTEM = { type: 'system' as const, component: 'ads' };

function safeErrorTag(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError';
  const code = 'code' in error && typeof error.code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(error.code) ? `:${error.code}` : '';
  const name = /^[A-Za-z0-9_.-]{1,40}$/.test(error.name) ? error.name : 'Error';
  return `${name}${code}`;
}

export type AdsCreativeJob = { orgId: string; requestId: string };

export interface AdsCreativeWorkerDeps {
  runtime: Runtime;
  store: BlobStore;
  writer?: Pick<AdsCreativeWriter, 'generate'> | null | undefined;
  meter?: AiMeter | undefined;
  budget?: DraftBudget | undefined;
}

// The org's brand color (#13858), saved in the eSign module's branding settings. It only decorates the picture, so a server
// without that module, or a failed read, leaves the request on the standard palette.
async function brandColorOf(runtime: Runtime, orgId: string): Promise<string | null> {
  if (!runtime.installed('sign')) return null;
  try {
    const { accentColor } = await runtime.query<{ accentColor: string | null }>('sign.branding.accent_color', {}, { actor: SYSTEM, orgId });
    return accentColor;
  } catch (error) {
    // An org may have switched eSign off: expected, so not logged.
    if (!(error instanceof DomainError && error.code === 'MODULE_OFF')) {
      console.error('[ads-creative] brand color not read', { error: safeErrorTag(error) });
    }
    return null;
  }
}

export async function runAdsCreative(deps: AdsCreativeWorkerDeps, job: AdsCreativeJob): Promise<string> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const none = async (code: string): Promise<void> => {
    try {
      await deps.runtime.execute('ads.creative.request_record', { requestId: job.requestId, outcome: 'none', code }, options);
    } catch (error) {
      // Never rethrow post-generation settlement errors into pg-boss retries (which would repeat billed AI calls);
      // the stale-request sweep expires any unsettled row cleanly.
      console.error('[ads-creative] settle failed', { requestId: job.requestId, code, error: safeErrorTag(error) });
    }
  };

  const source = await deps.runtime.query<AdsCreativeRequestSource | null>(
    'ads.creative.request_source',
    { requestId: job.requestId },
    options,
  );
  if (!source) return 'gone';

  const brandColor = await brandColorOf(deps.runtime, job.orgId);
  let creative: AdsCreativeGenerated | null = null;
  const useAi = source.mode === 'ai' && Boolean(deps.writer);

  if (!useAi) {
    // Deterministic AI-off or explicit template mode: zero external calls, zero AI budget spend.
    creative = generateDeterministicCreative({
      objective: source.objective,
      aspectRatio: source.aspectRatio,
      brief: source.brief,
      orgName: source.orgName,
      style: source.adStyle,
      brandColor,
      requestId: job.requestId,
    });
  } else {
    const ticket = deps.budget?.take(job.orgId, source.requestedBy);
    if (ticket && !ticket.allowed) {
      await none('RATE_LIMITED');
      return 'rate';
    }
    let result: AdsCreativeResult | null = null;
    let budgetSpent = false;
    try {
      const request = {
        objective: source.objective,
        aspectRatio: source.aspectRatio,
        brief: source.brief,
        orgName: source.orgName,
        requestId: job.requestId,
        ...(brandColor ? { brandColor } : {}),
        ...(source.adStyle ? { style: source.adStyle } : {}),
      };
      const writer = deps.writer!;
      result = deps.meter
        ? await withAiScope({ orgId: job.orgId, meter: deps.meter }, () => writer.generate(request))
        : await writer.generate(request);
    } catch (error) {
      budgetSpent = error instanceof AiBudgetExhaustedError;
      if (!budgetSpent) {
        console.error('[ads-creative] generation failed', { requestId: job.requestId, error: safeErrorTag(error) });
      }
    } finally {
      ticket?.release();
    }
    if (budgetSpent) {
      await none('AI_BUDGET');
      return 'budget';
    }
    if (!result) {
      await none('AI_ERROR');
      return 'error';
    }
    if (result.kind === 'none') {
      await none(result.code);
      return 'none';
    }
    creative = result.creative;
  }

  // Defense-in-depth validation of tainted bytes before BlobStore persistence.
  const checked = validateCreativeImageBytes(creative.imageBytes, CREATIVE_LIMITS.maxImageBytes, source.aspectRatio);
  if (!checked.ok) {
    await none(checked.code);
    return 'none';
  }
  const sniffed = photoType(creative.imageBytes, checked.contentType, true);
  if (!sniffed) {
    await none('IMAGE_INVALID_TYPE');
    return 'none';
  }
  const firstVariant = creative.variants[0];
  if (!firstVariant) {
    await none('COPY_EMPTY');
    return 'none';
  }

  // Persist generated assets with one inline retry and settle cleanly on failure so pg-boss never retries
  // the entire job and repeats already-billed AI copy/image provider calls.
  const baseName = creative.filename.replace(/\.[a-z0-9]+$/i, '') || 'ads-creative';
  const persistOnce = async (): Promise<string> => {
    const stored = await storePhoto(deps.store, job.orgId, Buffer.from(creative.imageBytes), sniffed, baseName);
    const ingested = await deps.runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { ...stored, source: 'social' },
      options,
    );
    const recorded = await deps.runtime.execute<{ recorded: boolean }>(
      'ads.creative.request_record',
      {
        requestId: job.requestId,
        outcome: 'written',
        fileId: ingested.fileId,
        aspectRatio: source.aspectRatio,
        headline: firstVariant.headline,
        primaryText: firstVariant.primaryText,
        cta: firstVariant.callToAction,
        copyVariants: creative.variants,
        promptSummary: creative.promptSummary,
        origin: creative.origin,
        styleProfileId: source.styleProfileId,
      },
      options,
    );
    return recorded.recorded ? 'written' : 'gone';
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await persistOnce();
    } catch (error) {
      console.error('[ads-creative] persist failed', { requestId: job.requestId, attempt: attempt + 1, error: safeErrorTag(error) });
      if (attempt === 1) {
        await none('STORAGE_ERROR');
        return 'error';
      }
    }
  }
  return 'error';
}

const SWEEP_MS = 10_000;
let lastSweep = 0;

export async function sweepAdsCreativeRequests(deps: { workerDb: Db; now?: () => number; force?: boolean }): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastSweep < SWEEP_MS) return 0;
  lastSweep = now;
  const { rows } = await sql<{ settled: number }>`SELECT ludy_ads.creative_request_sweep() AS settled`.execute(deps.workerDb);
  return rows[0]?.settled ?? 0;
}
