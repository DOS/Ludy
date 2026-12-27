// SPDX-License-Identifier: AGPL-3.0-only
// The launch of an approved campaign at the ad platform (ADR-0043 points 2 to 5, issue #2296, W2-3), run by the worker as the system. An approved plan leaves a
// ledger row (W2-2) and an event; this job runs it: it creates the plan's campaign, ad set and, for each text variant, a creative and an ad at the platform, every
// object PAUSED, and records each platform id. NOTHING IN THIS FILE UN-PAUSES AN OBJECT: a launch ends as objects created and paused (the step `paused`), and the
// activation is W2-4's, behind the caps re-check and the stop conditions. The job is handed the launch writers of this deployment: a frozen view of the writer of
// each provider with the calls of a launch and not one more (`LaunchWriter`), so it cannot revoke a token, change a status or delete anything.
//
// One platform call is three things, in this order, each in its own transaction (the same shape as Social's publish):
// 1. `ads.launch.begin` decides the next call: it re-checks every stop condition, re-reads the caps under the org's lock before the first call, and inserts the
//    call's row in the kernel's `external_call` ledger as `started` (key `ads.launch:<launch>:<attempt>:<step>`), COMMITTED before the platform is called. A row
//    it finds again is never called a second time blind: it says `reconcile` once the row is old enough to be lost, and `none` while a call may still be in flight.
// 2. The call: the job opens the sealed token with the credential broker (here and nowhere else), verifies once that it reaches the account before the first
//    create, resolves the names of the plan's regions and interests to the platform's ids before the ad set, and creates the object; or, for a `reconcile`, asks
//    the platform for the objects that carry the launch's tag and takes the one with exactly the expected name.
// 3. `ads.launch.record` settles the row (`succeeded` with the platform's id and the object's row in the same transaction; `failed`; or `ambiguous` when the answer
//    cannot be told: a timeout, a lost answer, a worker that died). A reconcile that finds nothing re-arms the row for one more call, which the job makes at once.
//
// Whatever dies where, no object is created twice: a worker that dies after the platform answered and before the record leaves a `started` row, which the next run
// reconciles by the tag and finds. The secret lives in one function's scope and is never logged, never put in an error, never sent to a command: the commands see
// ids, codes the platform answered and the objects' own ids.
import {
  AdPlatformError,
  adMediaAssetName,
  adMediaKind,
  adMediaMaxBytes,
  type AdCreativeMedia,
  type AdTargeting,
  type AdTargetingResolution,
  type LaunchWriter,
} from '@ludy/ad-platform';
import { LAUNCH_STEP_PAUSED, type ConnectionNote, type LaunchBegin, type LaunchRecorded, type LaunchResult, type LaunchWriterCaps } from '@ludy/mod-ads';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  BlobStoreAccessError,
  BlobTooLargeError,
  DomainError,
  readVerified,
  type BlobStore,
  type CredentialBroker,
  type Runtime,
} from '@ludy/kernel-runtime';
import { recordAfterCall } from './record-after-call.ts';

const SYSTEM = { type: 'system' as const, component: 'ads.launch' };

// The calls one run makes at most: a plan has at most eight objects, and a reconcile that finds nothing is followed by its call within the same step.
export const ADS_LAUNCH_MAX_STEPS = 12;
// One platform call (or one resolution of names, which is a few reads) may take this long before it is given up on as unclear; the writer's own requests are
// limited to twenty seconds each and aborted, so no request outlives its call.
const CALL_TIMEOUT_MS = 90_000;

export interface AdsLaunchJob {
  orgId: string;
  launchId: string;
}

export interface AdsLaunchDeps {
  runtime: Runtime;
  // Without one that can open a token (no credential key) nothing is begun.
  broker: CredentialBroker;
  writers: Readonly<Record<string, LaunchWriter>>;
  // Blob store for reading a plan's media-library file bytes before uploading to the ad platform (#2557).
  store?: BlobStore;
  // Clock for the send deadline check (defaults to Date.now; tests can advance it to simulate a stalled worker).
  now?: () => number;
}

export interface AdsLaunchResult {
  // The platform calls this run made (creates and reconciles).
  steps: number;
  // Why it ended: the reason begin gave, or what stopped the run.
  ended: string;
}

interface SealedChannelCredential {
  provider: string;
  externalAccountId: string;
  keyId: string;
  envelope: string;
}

interface LaunchMediaFile {
  id: string;
  content_type: string;
  storage_key: string;
  generation: string;
  sha256: string;
  size_bytes: number;
  source: string;
}

class Timeout extends Error {}

function timed<T>(run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Timeout('timeout')), CALL_TIMEOUT_MS);
    run().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('call failed'));
      },
    );
  });
}

// A code safe to record: the platform's own error code, or the class of a failure that is not the platform's (never a message, which a value could be in).
const safeCode = (code: string | undefined): string | null => (code && /^[A-Za-z0-9_.]{1,64}$/.test(code) ? code : null);
const codeOf = (error: unknown): string => {
  if (error instanceof AdPlatformError) return safeCode(error.code) ?? error.kind;
  if (error instanceof Timeout) return 'TIMEOUT';
  return 'ADAPTER_ERROR';
};

// What a failed platform call means for the record.
function failure(error: unknown): LaunchResult {
  if (error instanceof AdPlatformError) {
    if (error.kind === 'token_expired') return { kind: 'token', code: safeCode(error.code) };
    if (error.kind === 'bad_request' || error.kind === 'permission') return { kind: 'rejected', error: error.kind, code: safeCode(error.code) };
    return { kind: 'unknown', error: error.kind, code: safeCode(error.code) };
  }
  return { kind: 'unknown', error: 'unknown', code: codeOf(error) };
}

// What a failed check before the call means: no call was made, so a request refusal (`bad_request`, e.g. currency checks) ends as blocked with its specific code, while a platform `permission` refusal ends as rejected (`platform_refused`).
function beforeCall(error: unknown): LaunchResult {
  if (error instanceof AdPlatformError) {
    if (error.kind === 'token_expired') return { kind: 'token', code: safeCode(error.code) };
    if (error.kind === 'permission') return { kind: 'rejected', error: 'permission', code: safeCode(error.code) };
    if (error.kind === 'bad_request') return { kind: 'blocked', code: safeCode(error.code) ?? error.kind };
    return { kind: 'unknown', error: error.kind, code: safeCode(error.code) };
  }
  return { kind: 'unknown', error: 'unknown', code: codeOf(error) };
}

const capsOf = (writers: Readonly<Record<string, LaunchWriter>>): LaunchWriterCaps[] =>
  Object.entries(writers).map(([provider, writer]) => ({ provider, objectives: [...writer.capabilities.objectives], currencies: writer.capabilities.currencies ? [...writer.capabilities.currencies] : null, media: writer.capabilities.media }));

// One step of a launch from the work begin handed out. Returns whether the run goes on to the next step.
async function runStep(deps: AdsLaunchDeps, job: AdsLaunchJob, writer: LaunchWriter, work: Extract<LaunchBegin, { action: 'call' | 'reconcile' }>): Promise<{ next: boolean; ended: string }> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  let connectionNote: ConnectionNote | undefined;
  const record = (phase: 'call' | 'reconcile', result: LaunchResult) =>
    recordAfterCall('ads.launch.record', () =>
      deps.runtime.execute<LaunchRecorded>('ads.launch.record', { launchId: work.launchId, callKey: work.callKey, phase, result, ...(connectionNote ? { connection: connectionNote } : {}) }, options),
    );
  // The last create recorded ends the run as `paused` (objects created, paused), whatever the result of that step was called.
  const ended = (recorded: LaunchRecorded, why: string) => ({
    next: recorded.recorded && recorded.next === 'continue',
    ended: recorded.recorded ? (recorded.step === LAUNCH_STEP_PAUSED ? LAUNCH_STEP_PAUSED : why) : (recorded.reason ?? 'stale'),
  });

  // The token: opened here, for this one call, from the write connection's own sealed copy. A connection that is no longer active, or whose connector may no
  // longer use it, refuses (the kernel's credential query holds both).
  let secret: string;
  try {
    const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: work.connectionId }, options);
    secret = deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId: job.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId });
  } catch (error) {
    const code = error instanceof DomainError ? error.code.replace(/[^A-Za-z0-9_.]/g, '_').slice(0, 64) : 'CREDENTIAL_UNREADABLE';
    if (error instanceof DomainError && error.code === 'CHANNEL_OWNER_LEFT') connectionNote = { action: 'close_orphan' };
    // A reconcile that could not ask leaves the row unclear (the object may exist); a call that was not made ends the run.
    const result: LaunchResult = work.action === 'reconcile' ? { kind: 'unknowable', code } : { kind: 'blocked', code };
    return ended(await record(work.action, result), code);
  }

  // Late-start guard: a create must not be sent after the deadline from begin (or from a reconcile that re-armed the row), so a worker that stalled
  // cannot race another run's reconcile. Recording LATE_START leaves the call ambiguous for the next run to reconcile by tag.
  const now = deps.now ?? Date.now;
  let sendBeforeMs = Date.parse(work.sendBefore);
  const isLate = () => !Number.isFinite(sendBeforeMs) || now() >= sendBeforeMs;

  if (work.action === 'call' && isLate()) {
    return ended(await record('call', { kind: 'unknown', error: 'unknown', code: 'LATE_START' }), 'LATE_START');
  }

  // Before the first create and before every reconcile (including a create that follows a missing result): verify the token reaches the account, can run ads,
  // and matches the approved currency (changes nothing). A missing currency is refused here, never silently skipped.
  if (work.verify) {
    if (typeof work.account.currency !== 'string' || work.account.currency.trim() === '') {
      return ended(await record(work.action, { kind: 'blocked', code: 'CURRENCY_UNKNOWN' }), 'CURRENCY_UNKNOWN');
    }
    try {
      const verified = await timed(() => writer.verify(secret, work.account));
      if (!verified.canRunAds) {
        connectionNote = { action: 'mark_expired', reason: 'cannot_run_ads', ifVersion: work.connectionUpdatedAt };
        return ended(await record(work.action, { kind: 'blocked', code: 'cannot_run_ads' }), 'cannot_run_ads');
      }
    } catch (error) {
      if (error instanceof AdPlatformError && (error.kind === 'token_expired' || error.kind === 'permission')) {
        connectionNote = {
          action: 'mark_expired',
          reason: error.kind === 'token_expired' ? 'token_expired' : (safeCode(error.code) ?? 'permission'),
          ifVersion: work.connectionUpdatedAt,
        };
      }
      const result = beforeCall(error);
      return ended(await record(work.action, result), result.kind);
    }
  }

  if (work.action === 'reconcile') {
    let result: LaunchResult;
    try {
      const found = await timed(() => writer.findByTag(secret, work.account, work.level, work.tag));
      // By the tail of the name (the tag and what the object is: ASCII, so nothing a platform does to the plan's own text in a name can change it). Exactly one
      // object with this step's tail is the one; none at all is missing, and the call may be made again; anything else (two with this tail, or one with the tag and
      // a tail that is not a sibling's: a name the platform changed) cannot be told apart from it, so nothing is created and a person is told.
      const tailOf = (name: string): string | null => {
        const at = name.indexOf(work.tag);
        return at < 0 ? null : name.slice(at);
      };
      const mine = found.filter((o) => tailOf(o.name) === work.tail);
      const strange = found.filter((o) => {
        const tail = tailOf(o.name);
        return tail !== work.tail && (tail === null || !work.otherTails.includes(tail));
      });
      if (mine.length === 1 && strange.length === 0) result = { kind: 'found', externalId: (mine[0] as { id: string }).id };
      else if (mine.length === 0 && strange.length === 0) result = { kind: 'missing' };
      else result = { kind: 'unknowable', code: mine.length > 1 ? 'AMBIGUOUS_MATCH' : 'NAME_MISMATCH' };
    } catch (error) {
      if (error instanceof AdPlatformError && error.kind === 'token_expired') connectionNote = { action: 'mark_expired', reason: 'token_expired', ifVersion: work.connectionUpdatedAt };
      result = { kind: 'unknowable', code: codeOf(error) };
    }
    const recorded = await record('reconcile', result);
    // Found: recorded, and the run goes on. Missing: the row is armed for one more call, made below. Anything else ends the run.
    if (!(result.kind === 'missing' && recorded.recorded && recorded.next === 'call')) return ended(recorded, result.kind);
    connectionNote = undefined;
    if (recorded.sendBefore !== undefined) sendBeforeMs = Date.parse(recorded.sendBefore);
  }

  if (isLate()) {
    return ended(await record('call', { kind: 'unknown', error: 'unknown', code: 'LATE_START' }), 'LATE_START');
  }

  const request = work.request;
  // The ad set needs the platform's ids of the plan's regions and interests (a read): a name it does not know stops the launch with the names listed.
  let targeting: AdTargeting | null = null;
  if (request.level === 'ad_set') {
    const names = request.targeting;
    let resolved: AdTargetingResolution = { regions: [], interests: [], unknown: [] };
    if (names.regions.length > 0 || names.interests.length > 0) {
      try {
        resolved = await timed(() => writer.resolveTargeting(secret, { regions: names.regions, interests: names.interests }));
      } catch (error) {
        const result = beforeCall(error);
        if (result.kind === 'token') connectionNote = { action: 'mark_expired', reason: 'token_expired', ifVersion: work.connectionUpdatedAt };
        else if (result.kind === 'rejected' && result.error === 'permission') connectionNote = { action: 'mark_expired', reason: result.code ?? 'permission', ifVersion: work.connectionUpdatedAt };
        return ended(await record('call', result), result.kind);
      }
      if (resolved.unknown.length > 0) {
        return ended(await record('call', { kind: 'blocked', code: 'targeting_unknown', names: resolved.unknown.slice(0, 30).map((n) => n.slice(0, 100)) }), 'targeting_unknown');
      }
    }
    targeting = {
      countries: names.countries,
      regions: resolved.regions.map((r) => ({ key: r.key, name: r.name })),
      ageMin: names.ageMin,
      ageMax: names.ageMax,
      gender: names.gender,
      interests: resolved.interests.map((i) => ({ id: i.id, name: i.name })),
    };
  }

  // A creative with a media-library file reads its bytes through the kernel's file query and BlobStore (Ads reads no Social or media table).
  let media: AdCreativeMedia | undefined;
  if (request.level === 'creative' && request.mediaFileId !== null) {
    if (!deps.store) {
      return ended(await record('call', { kind: 'blocked', code: 'MEDIA_STORE_UNAVAILABLE' }), 'MEDIA_STORE_UNAVAILABLE');
    }
    let file: LaunchMediaFile;
    try {
      file = await deps.runtime.query<LaunchMediaFile>('kernel.file.get', { id: request.mediaFileId }, options);
    } catch (error) {
      const code =
        error instanceof DomainError
          ? error.code === 'NOT_FOUND'
            ? 'MEDIA_NOT_FOUND'
            : error.code === 'FILE_ORIGINAL_DELETED'
              ? 'MEDIA_DELETED'
              : (safeCode(error.code) ?? 'MEDIA_UNREADABLE')
          : 'MEDIA_UNREADABLE';
      return ended(await record('call', { kind: 'blocked', code }), code);
    }
    // Only Social media-library files (`source === 'social'`) may be uploaded to an ad platform: under SYSTEM actor, kernel.file.get
    // can read any org file (including confidential sign_* attachments, deposit QRs, meeting videos, and invoice uploads), so enforce the allowlist before reading bytes.
    if (file.source !== 'social') {
      return ended(await record('call', { kind: 'blocked', code: 'MEDIA_NOT_FOUND' }), 'MEDIA_NOT_FOUND');
    }
    const kind = adMediaKind(file.content_type);
    if (!kind) {
      return ended(await record('call', { kind: 'blocked', code: 'MEDIA_UNSUPPORTED_MIME' }), 'MEDIA_UNSUPPORTED_MIME');
    }
    const maxBytes = adMediaMaxBytes(kind);
    if (file.size_bytes <= 0) {
      return ended(await record('call', { kind: 'blocked', code: 'MEDIA_EMPTY' }), 'MEDIA_EMPTY');
    }
    if (file.size_bytes > maxBytes) {
      return ended(await record('call', { kind: 'blocked', code: 'MEDIA_TOO_LARGE' }), 'MEDIA_TOO_LARGE');
    }
    try {
      const bytes = await readVerified(deps.store, { key: file.storage_key, generation: file.generation, sha256: file.sha256 }, maxBytes);
      if (bytes.byteLength === 0) {
        return ended(await record('call', { kind: 'blocked', code: 'MEDIA_EMPTY' }), 'MEDIA_EMPTY');
      }
      media = {
        name: adMediaAssetName(work.tag, file.sha256, file.content_type),
        contentType: file.content_type,
        bytes,
      };
    } catch (error) {
      if (error instanceof BlobStoreAccessError) {
        return ended(await record('call', { kind: 'unknown', error: 'transient', code: 'MEDIA_STORE_ERROR' }), 'MEDIA_STORE_ERROR');
      }
      const code =
        error instanceof BlobNotFoundError
          ? 'MEDIA_NOT_FOUND'
          : error instanceof BlobIntegrityError
            ? 'MEDIA_INTEGRITY_ERROR'
            : error instanceof BlobTooLargeError
              ? 'MEDIA_TOO_LARGE'
              : 'MEDIA_UNREADABLE';
      return ended(await record('call', { kind: 'blocked', code }), code);
    }
  }

  if (isLate()) {
    return ended(await record('call', { kind: 'unknown', error: 'unknown', code: 'LATE_START' }), 'LATE_START');
  }

  let result: LaunchResult;
  try {
    const created = await timed(() => {
      if (request.level === 'campaign') return writer.createCampaign(secret, work.account, { name: request.name, objective: request.objective });
      if (request.level === 'ad_set') {
        return writer.createAdSet(secret, work.account, {
          name: request.name,
          campaignId: request.campaignId,
          objective: request.objective,
          dailyBudget: request.dailyBudget,
          startTime: request.startTime,
          endTime: request.endTime,
          targeting: targeting as AdTargeting,
          pageId: request.pageId ?? '',
        });
      }
      if (request.level === 'creative') {
        return writer.createCreative(secret, work.account, {
          name: request.name,
          pageId: request.pageId ?? '',
          ...(request.objective ? { objective: request.objective } : {}),
          linkUrl: request.linkUrl,
          headline: request.headline,
          primaryText: request.primaryText,
          callToAction: request.callToAction,
          ...(media ? { media } : {}),
        });
      }
      return writer.createAd(secret, work.account, { name: request.name, adSetId: request.adSetId, creativeId: request.creativeId });
    });
    result = { kind: 'accepted', externalId: created.id };
  } catch (error) {
    result = failure(error);
  }
  if (result.kind === 'token') connectionNote = { action: 'mark_expired', reason: 'token_expired', ifVersion: work.connectionUpdatedAt };
  else if (result.kind === 'rejected' && result.error === 'permission') connectionNote = { action: 'mark_expired', reason: result.code ?? 'permission', ifVersion: work.connectionUpdatedAt };
  return ended(await record('call', result), result.kind);
}

export async function runAdsLaunch(deps: AdsLaunchDeps, job: AdsLaunchJob): Promise<AdsLaunchResult> {
  // A worker that cannot open a token (no credential key) begins nothing: a begin commits a call's row, and a call that cannot be made must not leave one.
  if (deps.broker.id === 'none') return { steps: 0, ended: 'no_broker' };
  const options = { actor: SYSTEM, orgId: job.orgId };
  const writers = capsOf(deps.writers);
  let steps = 0;
  for (let n = 0; n < ADS_LAUNCH_MAX_STEPS; n += 1) {
    const work = await deps.runtime.execute<LaunchBegin>('ads.launch.begin', { launchId: job.launchId, writers }, options);
    if (work.action === 'none') return { steps, ended: work.reason };
    const writer = Object.hasOwn(deps.writers, work.provider) ? deps.writers[work.provider] : undefined;
    if (!writer) return { steps, ended: 'no_writer' };
    steps += 1;
    const done = await runStep(deps, job, writer, work);
    if (!done.next) return { steps, ended: done.ended };
  }
  return { steps, ended: 'max_steps' };
}
