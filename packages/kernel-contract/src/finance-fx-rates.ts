// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for the Multi-Bank & SBV FX Rate Lookup Hub RPC (financeFxRates.reference, #7912).
import { z } from 'zod';

export const FX_RATE_HUB_SOURCES = ['vietcombank', 'bidv', 'sbv'] as const;
export const zFxRateHubSource = z.enum(FX_RATE_HUB_SOURCES);
export type FxRateHubSource = z.infer<typeof zFxRateHubSource>;

export const zFxRateHubUnavailableReason = z.enum(['upstream_unavailable', 'disabled']).nullable();

export const zFxRateHubQuote = z.object({
  currency: z.string(),
  buyCash: z.string().nullable(),
  buyTransfer: z.string().nullable(),
  sell: z.string().nullable(),
  mid: z.string().nullable(),
  source: zFxRateHubSource,
  effectiveDate: z.string().nullable(),
});
export type FxRateHubQuote = z.infer<typeof zFxRateHubQuote>;

export const zFxRatesHubReferenceInput = z.object({
  source: zFxRateHubSource.default('vietcombank'),
  currencies: z.array(z.string().trim().min(3).max(3)).max(32).optional(),
  forceRefresh: z.boolean().optional(),
});
export type FxRatesHubReferenceInput = z.infer<typeof zFxRatesHubReferenceInput>;

export const zFxRatesHubReferenceResult = z.object({
  source: zFxRateHubSource,
  effectiveDate: z.string().nullable(),
  fetchedAt: z.string().nullable(),
  stale: z.boolean(),
  unavailableReason: zFxRateHubUnavailableReason,
  rates: z.array(zFxRateHubQuote),
});
export type FxRatesHubReferenceResult = z.infer<typeof zFxRatesHubReferenceResult>;
