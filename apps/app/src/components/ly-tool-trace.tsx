// SPDX-License-Identifier: AGPL-3.0-only
// Accessible Tool-Trace Chip row for the Interactive Ly Finance Operations Drawer (Wave 67b, #7934).
// Displays localized tool labels (never model-generated), semantic status indicators, and tabular
// row counts / durations with zero raw PII and >= 12px typography.
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { cn } from '@ludy/ui/lib/utils';
import type { LyOpsTraceItem } from '../lib/ly-ops.ts';

function statusTone(status: LyOpsTraceItem['status']): string {
  switch (status) {
    case 'running':
      return 'border-border bg-muted text-foreground';
    case 'done':
      return 'border-success/40 bg-success/10 text-success';
    case 'truncated':
      return 'border-warning/40 bg-warning/10 text-warning';
    case 'denied':
      return 'border-border bg-muted text-muted-foreground';
    case 'error':
      return 'border-destructive/40 bg-destructive/10 text-destructive';
  }
}

function statusMark(status: LyOpsTraceItem['status']): string {
  switch (status) {
    case 'running':
      return '...';
    case 'done':
      return '✓';
    case 'truncated':
      return '!';
    case 'denied':
      return '×';
    case 'error':
      return '!';
  }
}

export function LyToolTraceChips({ traces }: { readonly traces: readonly LyOpsTraceItem[] }) {
  const t = useTranslations('lyOps');
  if (traces.length === 0) return null;

  return (
    <div
      className="flex flex-wrap gap-1.5"
      role="list"
      aria-label={t('traceListLabel')}
      data-testid="ly-tool-trace-list"
    >
      {traces.map((trace) => {
        const label = t(`tools.${trace.tool}`);
        const statusText = t(`traceStatus.${trace.status}`);
        const metaParts: string[] = [];
        if (trace.periodLabel) metaParts.push(trace.periodLabel);
        if (trace.status !== 'running' && trace.rowCount !== undefined) {
          metaParts.push(t('traceRows', { count: String(trace.rowCount) }));
        }
        if (trace.status !== 'running' && trace.durationMs !== undefined) {
          metaParts.push(`${trace.durationMs}ms`);
        }

        return (
          <div key={`${trace.step}-${trace.tool}`} role="listitem">
            <Badge
              variant="outline"
              className={cn(
                'max-w-full gap-1.5 rounded-full px-2.5 py-1 text-xs font-normal whitespace-normal',
                statusTone(trace.status),
              )}
              data-testid={`ly-trace-chip-${trace.tool}`}
              data-status={trace.status}
            >
              <span
                aria-hidden="true"
                className={cn('font-mono text-xs font-semibold', trace.status === 'running' && 'animate-pulse')}
              >
                {statusMark(trace.status)}
              </span>
              <span className="font-medium text-foreground">{label}</span>
              <span className="sr-only">{statusText}</span>
              {metaParts.length > 0 && (
                <span className="font-mono text-xs tabular-nums text-muted-foreground">
                  {metaParts.join(' · ')}
                </span>
              )}
            </Badge>
          </div>
        );
      })}
    </div>
  );
}
