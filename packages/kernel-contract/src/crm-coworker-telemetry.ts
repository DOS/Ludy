// SPDX-License-Identifier: AGPL-3.0-only
// Zero-LLM, zero-PII aggregate telemetry for AI coworker proposal outcomes across Dy (sales), Uy (marketing),
// and Ly (books when finance is enabled and caller is owner/admin) (#9315).
import { z } from 'zod';
import { ratePct } from './conversations.ts';

export const COWORKER_TELEMETRY_WINDOWS = ['7d', '30d', '90d'] as const;
export type CoworkerTelemetryWindow = (typeof COWORKER_TELEMETRY_WINDOWS)[number];

export const COWORKER_TELEMETRY_WINDOW_DAYS: Readonly<Record<CoworkerTelemetryWindow, 7 | 30 | 90>> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

export const COWORKER_TELEMETRY_KEYS = ['sales', 'marketing', 'books'] as const;
export type CoworkerTelemetryKey = (typeof COWORKER_TELEMETRY_KEYS)[number];

// 'org': org owners/admins see full org coworker ROI (sales, marketing, and books when enabled).
// 'engage': members/viewers see safe RLS-scoped CRM/Marketing summary only (books omitted).
export const COWORKER_TELEMETRY_SCOPES = ['org', 'engage'] as const;
export type CoworkerTelemetryScope = (typeof COWORKER_TELEMETRY_SCOPES)[number];

export const zCoworkerTelemetrySummaryInput = z.strictObject({
  window: z.enum(COWORKER_TELEMETRY_WINDOWS).default('30d'),
});
export type CoworkerTelemetrySummaryInput = z.infer<typeof zCoworkerTelemetrySummaryInput>;

export const zCoworkerTelemetryMetrics = z.strictObject({
  preparedCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  decidedCount: z.number().int().nonnegative(),
  acceptedAsIsCount: z.number().int().nonnegative(),
  acceptedWithEditCount: z.number().int().nonnegative(),
  dismissedCount: z.number().int().nonnegative(),
  expiredCount: z.number().int().nonnegative(),
  acceptAsIsPct: z.number().min(0).max(100).nullable(),
  acceptWithEditPct: z.number().min(0).max(100).nullable(),
  dismissPct: z.number().min(0).max(100).nullable(),
  medianTimeToActionSeconds: z.number().int().nonnegative().nullable(),
  medianTimeToActionMinutes: z.number().nonnegative().nullable(),
  manualActionsSaved: z.number().int().nonnegative(),
});
export type CoworkerTelemetryMetrics = z.infer<typeof zCoworkerTelemetryMetrics>;

export const zCoworkerTelemetryRow = zCoworkerTelemetryMetrics.extend({
  coworker: z.enum(COWORKER_TELEMETRY_KEYS),
});
export type CoworkerTelemetryRow = z.infer<typeof zCoworkerTelemetryRow>;

export const zCoworkerTelemetrySummary = z.strictObject({
  window: z.enum(COWORKER_TELEMETRY_WINDOWS),
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]),
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  scope: z.enum(COWORKER_TELEMETRY_SCOPES),
  enabledCoworkers: z.array(z.enum(COWORKER_TELEMETRY_KEYS)),
  overall: zCoworkerTelemetryMetrics,
  coworkers: z.array(zCoworkerTelemetryRow),
});
export type CoworkerTelemetrySummary = z.infer<typeof zCoworkerTelemetrySummary>;

export interface RawCoworkerTelemetryCounts {
  preparedCount: number;
  pendingCount: number;
  acceptedAsIsCount: number;
  acceptedWithEditCount: number;
  dismissedCount: number;
  expiredCount: number;
  medianTimeToActionSeconds: number | null;
  manualActionsSaved: number;
}

/** Pure calculator converting SQL aggregate counts into bounded percentage and duration metrics (#9315). */
export function buildCoworkerTelemetryMetrics(raw: RawCoworkerTelemetryCounts): CoworkerTelemetryMetrics {
  const decidedCount = raw.acceptedAsIsCount + raw.acceptedWithEditCount + raw.dismissedCount + raw.expiredCount;
  const medianSeconds =
    raw.medianTimeToActionSeconds !== null && Number.isFinite(raw.medianTimeToActionSeconds)
      ? Math.max(0, Math.round(raw.medianTimeToActionSeconds))
      : null;
  const medianMinutes = medianSeconds === null ? null : Math.round((medianSeconds / 60) * 10) / 10;
  return {
    preparedCount: raw.preparedCount,
    pendingCount: raw.pendingCount,
    decidedCount,
    acceptedAsIsCount: raw.acceptedAsIsCount,
    acceptedWithEditCount: raw.acceptedWithEditCount,
    dismissedCount: raw.dismissedCount,
    expiredCount: raw.expiredCount,
    acceptAsIsPct: ratePct(raw.acceptedAsIsCount, decidedCount),
    acceptWithEditPct: ratePct(raw.acceptedWithEditCount, decidedCount),
    dismissPct: ratePct(raw.dismissedCount + raw.expiredCount, decidedCount),
    medianTimeToActionSeconds: medianSeconds,
    medianTimeToActionMinutes: medianMinutes,
    manualActionsSaved: raw.manualActionsSaved,
  };
}

export const EMPTY_COWORKER_TELEMETRY_METRICS: CoworkerTelemetryMetrics = buildCoworkerTelemetryMetrics({
  preparedCount: 0,
  pendingCount: 0,
  acceptedAsIsCount: 0,
  acceptedWithEditCount: 0,
  dismissedCount: 0,
  expiredCount: 0,
  medianTimeToActionSeconds: null,
  manualActionsSaved: 0,
});
