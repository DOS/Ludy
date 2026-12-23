// SPDX-License-Identifier: AGPL-3.0-only
// Entry point for @ludy/sign: exports the CA signing port, open HashAnchorProvider port and Merkle engine,
// SSRF-safe URL helpers, offline sandbox adapter, VNPT SmartCA / Viettel MySign / MISA WeSign adapters, and getCaAdapter factory.
import { createMisaWeSignAdapter } from './misa-wesign.ts';
import {
  CaProviderError,
  isCaProvider,
  type CaAdapterOptions,
  type CaProviderId,
  type CaSigningAdapter,
} from './port.ts';
import { createSandboxCaAdapter } from './sandbox.ts';
import { createViettelMySignAdapter } from './viettel-mysign.ts';
import { createVnptSmartCaAdapter } from './vnpt-smartca.ts';

export * from './anchor-port.ts';
export * from './embed.ts';
export * from './embed-kit.ts';
export * from './follow-up-copy.ts';
export * from './monthly-value-rollup.ts';
export * from './port.ts';
export * from './renewal-export.ts';
export * from './sandbox.ts';
export * from './vnpt-smartca.ts';
export * from './viettel-mysign.ts';
export * from './misa-wesign.ts';
export {
  assembleDetachedCmsSignedData,
  cmsHasCadesSignedAttrs,
  cmsHasSignedAttrs,
  decodeDerCertificate,
  derCertToPem,
  isCmsSignedDataDer,
  prepareCadesSignedAttrs,
  preparePadesSignedAttrs,
  resolveCmsOrWrapRawSignature,
} from './cms-der.ts';
export {
  assertSafeCaBaseUrl,
  assertSafeCaRequestUrl,
  createPinnedCaFetch,
  defaultPinnedCaFetch,
  isPublicCaIpAddress,
  isSafePublicFqdn,
  isValidDerSequence,
  type PinnedDnsAddress,
  type PinnedDnsLookup,
} from './http.ts';

export function getCaAdapter(provider: CaProviderId, options: CaAdapterOptions = {}): CaSigningAdapter {
  if (!isCaProvider(provider)) {
    throw new CaProviderError('invalid_request', 'unsupported CA provider');
  }
  switch (provider) {
    case 'sandbox':
      return createSandboxCaAdapter(options.now ? { now: options.now } : {}).adapter;
    case 'vnpt_smartca':
      return createVnptSmartCaAdapter(options);
    case 'viettel_mysign':
      return createViettelMySignAdapter(options);
    case 'misa_wesign':
      return createMisaWeSignAdapter(options);
  }
}
