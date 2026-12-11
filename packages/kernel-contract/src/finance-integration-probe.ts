// SPDX-License-Identifier: AGPL-3.0-only
// Stateless 1-click Test-Before-Save integration probes for Finance (Wave 66c, Refs #7990, #7895).
// Candidate credentials stay in memory for the single probe call and are never persisted or echoed.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const INTEGRATION_PROBE_FAMILIES = ['einvoice', 'bank_feed', 'misa_amis'] as const;
export type IntegrationProbeFamily = (typeof INTEGRATION_PROBE_FAMILIES)[number];

export const INTEGRATION_PROBE_OUTCOMES = [
  'OK',
  'AUTH_FAILED',
  'TAX_CODE_MISMATCH',
  'PERMISSION_DENIED',
  'RATE_LIMITED',
  'ENDPOINT_UNREACHABLE',
  'TIMEOUT',
  'BAD_RESPONSE',
] as const;
export type IntegrationProbeOutcome = (typeof INTEGRATION_PROBE_OUTCOMES)[number];

export const zIntegrationProbeSummary = z.object({
  templatesCount: z.number().int().min(0).optional(),
  accountsCount: z.number().int().min(0).optional(),
  companyMatched: z.boolean().optional(),
});
export type IntegrationProbeSummary = z.infer<typeof zIntegrationProbeSummary>;

export const zIntegrationProbeResult = z.object({
  status: z.enum(INTEGRATION_PROBE_OUTCOMES),
  summary: zIntegrationProbeSummary.optional(),
});
export type IntegrationProbeResult = z.infer<typeof zIntegrationProbeResult>;

export const zIntegrationProbeInput = z.discriminatedUnion('family', [
  z.object({
    family: z.literal('einvoice'),
    provider: z.string().trim().min(1).max(64),
    legalEntityId: zId.nullable().optional(),
    sellerTaxCode: z.string().trim().max(20).nullable().optional(),
    fields: z.record(z.string().max(64), z.string().max(500)),
  }),
  z.object({
    family: z.literal('bank_feed'),
    provider: z.enum(['bank_sandbox', 'bank_tingee', 'bank_sepay']),
    clientId: z.string().trim().max(200).optional(),
    secretToken: z.string().trim().max(200).optional(),
    apiToken: z.string().trim().max(500).optional(),
    webhookSecret: z.string().trim().max(500).optional(),
  }),
  z.object({
    family: z.literal('misa_amis'),
    product: z.enum(['amis', 'asp']),
    legalEntityId: zId.nullable().optional(),
    accessCode: z.string().trim().min(1).max(500),
  }),
]);
export type IntegrationProbeInput = z.infer<typeof zIntegrationProbeInput>;
