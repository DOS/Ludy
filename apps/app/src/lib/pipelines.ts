// SPDX-License-Identifier: AGPL-3.0-only
// Shared client helpers for multi-pipeline CRM screens (#11938): defensive query normalization so legacy unit
// test mocks stay compatible, active/default resolution, and per-pipeline stage filtering.
import type { PipelineStage, SalesPipeline } from '@ludy/kernel-contract';

export function normalizePipelines(data: unknown): SalesPipeline[] {
  if (!Array.isArray(data)) return [];
  return data.filter(
    (item): item is SalesPipeline =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as SalesPipeline).id === 'string' &&
      typeof (item as SalesPipeline).name === 'string' &&
      typeof (item as SalesPipeline).isDefault === 'boolean',
  );
}

export function activePipelinesOf(pipelines: readonly SalesPipeline[]): SalesPipeline[] {
  return pipelines.filter((p) => p.archivedAt === null);
}

export function defaultPipelineOf(pipelines: readonly SalesPipeline[]): SalesPipeline | null {
  const active = activePipelinesOf(pipelines);
  return active.find((p) => p.isDefault) ?? active[0] ?? null;
}

export function stagesForPipeline(
  stages: readonly PipelineStage[],
  pipelineId: string | null | undefined,
): PipelineStage[] {
  if (!pipelineId) return [...stages];
  const tagged = stages.some((s) => typeof s.pipelineId === 'string' && s.pipelineId.length > 0);
  if (!tagged) return [...stages];
  const matching = stages.filter((s) => s.pipelineId === pipelineId);
  return matching.length > 0 ? matching : [...stages];
}
