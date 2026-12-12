// SPDX-License-Identifier: AGPL-3.0-only
// What the launch job is given of an ad platform's writer (ADR-0043, issue #2296, W2-3): the calls of a launch and nothing else. Like the revoke worker's view
// (revokers.ts), it is a new, frozen object that calls the writer's methods through closures, so what the job holds cannot reach anything the list below does
// not name, not even by a cast: no `revokeToken`, and no `setStatus`, which is the pause and archive of W2-4 and the activation that W2-4 adds. The four
// creates leave every object PAUSED, so the launch job cannot spend: a launch ends W2-3 as objects created, paused. A test pins both the view and the source of
// this file.
import { AdPlatformError } from './index.ts';
import { activatorOf, type AdActivator } from './activators.ts';
import { GoogleAdActivator } from './google-activate.ts';
import { GoogleAdManager } from './google-manage.ts';
import { GoogleAdStateReader } from './google-state.ts';
import { GOOGLE_WRITE_PROVIDER } from './google-write-connector.ts';
import { GoogleAdWriter } from './google-write.ts';
import { MetaAdActivator } from './meta-activate.ts';
import { MetaAdManager } from './meta-manage.ts';
import { managerOf, type AdManager } from './managers.ts';
import { SandboxAdManager } from './sandbox-manage.ts';
import { META_WRITE_PROVIDER } from './meta-write-connector.ts';
import { MetaAdWriter } from './meta-write.ts';
import { MetaAdStateReader } from './meta-state.ts';
import { pauserOf, type AdPauser } from './pausers.ts';
import { SandboxAdActivator } from './sandbox-activate.ts';
import { SandboxAdStateReader } from './sandbox-state.ts';
import { sandboxAdWriter, type SandboxAdWriter } from './sandbox-write.ts';
import { stateReaderOf, type AdStateReader } from './state-readers.ts';
import { TikTokAdActivator } from './tiktok-activate.ts';
import { TikTokAdManager } from './tiktok-manage.ts';
import { TikTokAdStateReader } from './tiktok-state.ts';
import { TIKTOK_WRITE_PROVIDER } from './tiktok-write-connector.ts';
import { TikTokAdWriter } from './tiktok-write.ts';
import { XAdActivator } from './x-activate.ts';
import { XAdManager } from './x-manage.ts';
import { XAdStateReader } from './x-state.ts';
import { X_WRITE_PROVIDER } from './x-write-connector.ts';
import { XAdWriter } from './x-write.ts';
import type { AdWriter, AdWriterAccount, AdWriterVerification } from './writer.ts';

export type LaunchWriter = Omit<Pick<AdWriter, 'capabilities' | 'verify' | 'resolveTargeting' | 'createCampaign' | 'createAdSet' | 'createCreative' | 'createAd' | 'findByTag'>, 'verify'> & {
  // The launch job always passes the account currency so verify never skips the currency check.
  verify(secret: string, account: AdWriterAccount): Promise<AdWriterVerification>;
};

export function launchWriterOf(writer: LaunchWriter): LaunchWriter {
  return Object.freeze({
    capabilities: writer.capabilities,
    verify: (secret, account) => {
      if (typeof account.currency !== 'string' || account.currency.trim() === '') return Promise.reject(new AdPlatformError('bad_request', 'CURRENCY_UNKNOWN'));
      return writer.verify(secret, account);
    },
    resolveTargeting: (secret, query) => writer.resolveTargeting(secret, query),
    createCampaign: (secret, account, input) => writer.createCampaign(secret, account, input),
    createAdSet: (secret, account, input) => writer.createAdSet(secret, account, input),
    createCreative: (secret, account, input) => writer.createCreative(secret, account, input),
    createAd: (secret, account, input) => writer.createAd(secret, account, input),
    findByTag: (secret, account, level, tag) => writer.findByTag(secret, account, level, tag),
  });
}

export interface LaunchWritersOptions {
  // The offline sandbox's writer: `true` for the one of the process, or an instance (the tests' own, with its faults).
  sandbox?: boolean | SandboxAdWriter;
  // Meta's: only a deployment that was told to launch live has it (ADS_LIVE_LAUNCH), with the secret of the write app that issued the token.
  meta?: { writeAppSecret: string; graphVersion?: string };
  // Google Ads: only a deployment that was told to launch live has it (ADS_LIVE_LAUNCH), with its own write OAuth client and developer token.
  google?: { clientId: string; clientSecret: string; developerToken: string; version?: string };
  // TikTok's: only a deployment that was told to launch live has it (ADS_LIVE_LAUNCH), with the write app credentials.
  tiktok?: { appId: string; appSecret: string; version?: string };
  // X Ads v12: only when ADS_LIVE_LAUNCH is on, with the write app OAuth 2.0 client credentials.
  x?: { clientId: string; clientSecret: string; version?: string };
}

// The launch writers of a deployment, by the provider id of the write connection they work with. A provider without one has no entry: its launches stay queued,
// untouched, until a deployment that has one runs them. The map is frozen too.
export function adLaunchWriters(options: LaunchWritersOptions): Readonly<Record<string, LaunchWriter>> {
  const writers: Record<string, LaunchWriter> = {};
  if (options.sandbox) {
    const sandbox = options.sandbox === true ? sandboxAdWriter : options.sandbox;
    writers[sandbox.provider] = launchWriterOf(sandbox);
  }
  if (options.meta) {
    const graphVersion = options.meta.graphVersion;
    const meta = new MetaAdWriter({ appSecret: options.meta.writeAppSecret, ...(graphVersion ? { graphVersion } : {}) });
    writers[meta.provider] = launchWriterOf(meta);
  }
  if (options.google) {
    const google = new GoogleAdWriter(options.google);
    writers[google.provider] = launchWriterOf(google);
  }
  if (options.tiktok) {
    const version = options.tiktok.version;
    const tiktok = new TikTokAdWriter({ appId: options.tiktok.appId, appSecret: options.tiktok.appSecret, ...(version ? { version } : {}) });
    writers[tiktok.provider] = launchWriterOf(tiktok);
  }
  if (options.x) {
    const xWriter = new XAdWriter(options.x);
    writers[X_WRITE_PROVIDER] = launchWriterOf(xWriter);
  }
  return Object.freeze(writers);
}

// The pausers of a deployment (W2-4a), by the provider id of the write connection they work with: the narrowed view the pause job is given of the same writers
// (pausers.ts): it finds the objects that carry a launch's tag and sets them PAUSED, and nothing else. A provider without a writer has none. The map is frozen too.
export function adPausers(options: LaunchWritersOptions): Readonly<Record<string, AdPauser>> {
  const pausers: Record<string, AdPauser> = {};
  if (options.sandbox) {
    const sandbox = options.sandbox === true ? sandboxAdWriter : options.sandbox;
    pausers[sandbox.provider] = pauserOf(sandbox);
  }
  if (options.meta) {
    const graphVersion = options.meta.graphVersion;
    const meta = new MetaAdWriter({ appSecret: options.meta.writeAppSecret, ...(graphVersion ? { graphVersion } : {}) });
    pausers[meta.provider] = pauserOf(meta);
  }
  if (options.google) {
    const google = new GoogleAdWriter(options.google);
    pausers[google.provider] = pauserOf(google);
  }
  if (options.tiktok) {
    const version = options.tiktok.version;
    const tiktok = new TikTokAdWriter({ appId: options.tiktok.appId, appSecret: options.tiktok.appSecret, ...(version ? { version } : {}) });
    pausers[tiktok.provider] = pauserOf(tiktok);
  }
  if (options.x) {
    const xWriter = new XAdWriter(options.x);
    pausers[X_WRITE_PROVIDER] = pauserOf(xWriter);
  }
  return Object.freeze(pausers);
}

// The activators of a deployment (W2-4b), by the provider id of the write connection they work with: the frozen view the activation job is given (activators.ts), apart
// from the writers above, so the view that creates cannot switch anything on. Meta's is built with the same switch as its writer (ADS_LIVE_LAUNCH), with the secret of the
// same write app. A provider without one has no entry: its launches stay paused until a deployment that has one runs them. The map is frozen too.
export function adActivators(options: LaunchWritersOptions): Readonly<Record<string, AdActivator>> {
  const activators: Record<string, AdActivator> = {};
  if (options.sandbox) {
    const sandbox = options.sandbox === true ? sandboxAdWriter : options.sandbox;
    activators[sandbox.provider] = activatorOf(new SandboxAdActivator(sandbox));
  }
  if (options.meta) {
    const graphVersion = options.meta.graphVersion;
    activators[META_WRITE_PROVIDER] = activatorOf(new MetaAdActivator({ appSecret: options.meta.writeAppSecret, ...(graphVersion ? { graphVersion } : {}) }));
  }
  if (options.google) {
    activators[GOOGLE_WRITE_PROVIDER] = activatorOf(new GoogleAdActivator(options.google));
  }
  if (options.tiktok) {
    const version = options.tiktok.version;
    activators[TIKTOK_WRITE_PROVIDER] = activatorOf(new TikTokAdActivator(version ? { version } : {}));
  }
  if (options.x) {
    activators[X_WRITE_PROVIDER] = activatorOf(new XAdActivator(options.x));
  }
  return Object.freeze(activators);
}

// The state readers of a deployment (#3301), by the provider id of the write connection they work with: the frozen view the state job is given (state-readers.ts), which reads
// what the platform says of the objects of a launch and nothing else. Built with the same switches as the writer (the sandbox; Meta's only where ADS_LIVE_LAUNCH is on, with the
// secret of the same write app). A provider without one has no entry: its objects keep the last state they had. The map is frozen too.
export function adStateReaders(options: LaunchWritersOptions): Readonly<Record<string, AdStateReader>> {
  const readers: Record<string, AdStateReader> = {};
  if (options.sandbox) {
    const sandbox = options.sandbox === true ? sandboxAdWriter : options.sandbox;
    readers[sandbox.provider] = stateReaderOf(new SandboxAdStateReader(sandbox));
  }
  if (options.meta) {
    const graphVersion = options.meta.graphVersion;
    readers[META_WRITE_PROVIDER] = stateReaderOf(new MetaAdStateReader({ appSecret: options.meta.writeAppSecret, ...(graphVersion ? { graphVersion } : {}) }));
  }
  if (options.google) {
    readers[GOOGLE_WRITE_PROVIDER] = stateReaderOf(new GoogleAdStateReader(options.google));
  }
  if (options.tiktok) {
    const version = options.tiktok.version;
    readers[TIKTOK_WRITE_PROVIDER] = stateReaderOf(new TikTokAdStateReader(version ? { version } : {}));
  }
  if (options.x) {
    readers[X_WRITE_PROVIDER] = stateReaderOf(new XAdStateReader(options.x));
  }
  return Object.freeze(readers);
}

// The managers of a deployment (#3835, W4), by the provider id of the write connection they work with: the frozen view the manage job is given (managers.ts), which changes a live
// launch's objects (a status, the ad set's budget and end time) and reads them back, and nothing else. Built with the same switches as the writer (the sandbox; Meta's only where
// ADS_LIVE_LAUNCH is on, with the secret of the same write app). The status changes go through the writer (pause, archive) and the activator (switch on) the deployment already
// has, which are built here and handed in, so the file that sends the switch-on stays the activation's. A provider without one has no entry: its changes stay queued. The map is
// frozen too.
export function adManagers(options: LaunchWritersOptions): Readonly<Record<string, AdManager>> {
  const managers: Record<string, AdManager> = {};
  if (options.sandbox) {
    const sandbox = options.sandbox === true ? sandboxAdWriter : options.sandbox;
    managers[sandbox.provider] = managerOf(new SandboxAdManager(sandbox, new SandboxAdActivator(sandbox)));
  }
  if (options.meta) {
    const graphVersion = options.meta.graphVersion;
    const versioned = graphVersion ? { graphVersion } : {};
    const writer = new MetaAdWriter({ appSecret: options.meta.writeAppSecret, ...versioned });
    const activator = new MetaAdActivator({ appSecret: options.meta.writeAppSecret, ...versioned });
    managers[META_WRITE_PROVIDER] = managerOf(new MetaAdManager({ appSecret: options.meta.writeAppSecret, writer, activator, ...versioned }));
  }
  if (options.google) {
    const googleWriter = new GoogleAdWriter(options.google);
    const googleActivator = new GoogleAdActivator(options.google);
    managers[GOOGLE_WRITE_PROVIDER] = managerOf(new GoogleAdManager({ ...options.google, writer: googleWriter, activator: googleActivator }));
  }
  if (options.tiktok) {
    const version = options.tiktok.version;
    const versioned = version ? { version } : {};
    const tiktokWriter = new TikTokAdWriter({ appId: options.tiktok.appId, appSecret: options.tiktok.appSecret, ...versioned });
    const tiktokActivator = new TikTokAdActivator(versioned);
    managers[TIKTOK_WRITE_PROVIDER] = managerOf(new TikTokAdManager({ writer: tiktokWriter, activator: tiktokActivator, ...versioned }));
  }
  if (options.x) {
    const xWriter = new XAdWriter(options.x);
    const xActivator = new XAdActivator(options.x);
    managers[X_WRITE_PROVIDER] = managerOf(new XAdManager({ ...options.x, writer: xWriter, activator: xActivator }));
  }
  return Object.freeze(managers);
}
