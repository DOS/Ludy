// SPDX-License-Identifier: AGPL-3.0-only
// Shared semantic stage colors for Deals surfaces (Board columns, Create Deal stage picker, Deal Detail stage pill).
import type { PipelineStage } from '@ludy/kernel-contract';

export interface StageVisualStyle {
  column: string;
  pill: string;
  dot: string;
}

const OPEN_STAGE_STYLES: readonly { pill: string; dot: string }[] = [
  { pill: 'bg-muted text-foreground', dot: 'bg-muted-foreground' },
  { pill: 'bg-label-blue/15 text-foreground', dot: 'bg-label-blue' },
  { pill: 'bg-label-purple/15 text-foreground', dot: 'bg-label-purple' },
  { pill: 'bg-label-orange/15 text-foreground', dot: 'bg-label-orange' },
  { pill: 'bg-label-teal/15 text-foreground', dot: 'bg-label-teal' },
  { pill: 'bg-label-pink/15 text-foreground', dot: 'bg-label-pink' },
];

export function stageVisualStyle(kind: PipelineStage['kind'], openIndex: number): StageVisualStyle {
  if (kind === 'won') {
    return {
      column: 'border-success/25 bg-success/5',
      pill: 'bg-success/15 text-foreground',
      dot: 'bg-success',
    };
  }
  if (kind === 'lost') {
    return {
      column: 'border-destructive/25 bg-destructive/5',
      pill: 'bg-destructive/15 text-foreground',
      dot: 'bg-destructive',
    };
  }
  const open = OPEN_STAGE_STYLES[Math.max(0, openIndex) % OPEN_STAGE_STYLES.length]!;
  return {
    column: 'border-border/70 bg-muted/35',
    pill: open.pill,
    dot: open.dot,
  };
}

export function stageVisualStyleById(stages: readonly PipelineStage[], stageId: string): StageVisualStyle {
  let openIndex = 0;
  for (const s of stages) {
    if (s.id === stageId) {
      return stageVisualStyle(s.kind, openIndex);
    }
    if (s.kind === 'open') {
      openIndex += 1;
    }
  }
  return stageVisualStyle('open', 0);
}
