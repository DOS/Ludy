// SPDX-License-Identifier: AGPL-3.0-only
// Reusable Company OKR (HR OKR) cascade picker, alignment badge, and org-scoped hook (Wave 27 Slice 1, #9636).
import { useQuery } from '@tanstack/react-query';
import type {
  HrOkrAlignmentObjective,
  HrOkrAlignmentOptionsResult,
  ProjectGoalHrAlignment,
} from '@ludy/kernel-contract';
import { useEffect, useId, useRef } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import * as apiModule from '../../lib/api.ts';
import { orpc, queryClient } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isSameOrgContext, readLiveOrgSlug } from '../../lib/notes-cache-guard.ts';
import {
  captureCurrentOrg,
  isSameOrgContext as isSameProjectOrgContext,
} from '../../lib/project-optimistic.ts';

function isExpectedHrUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; status?: unknown; data?: { code?: unknown; status?: unknown } };
  const code = typeof candidate.code === 'string'
    ? candidate.code
    : typeof candidate.data?.code === 'string'
      ? candidate.data.code
      : '';
  const status = typeof candidate.status === 'number'
    ? candidate.status
    : typeof candidate.data?.status === 'number'
      ? candidate.data.status
      : 0;
  return (
    code === 'MODULE_OFF' ||
    code === 'FORBIDDEN' ||
    code === 'NOT_FOUND' ||
    status === 403 ||
    status === 404 ||
    status === 409
  );
}

interface HrOkrAlignmentOptionsState {
  available: boolean;
  objectives: HrOkrAlignmentObjective[];
}

export function useHrOkrAlignmentOptions({
  enabled = true,
  orgSlug,
}: {
  enabled?: boolean | undefined;
  orgSlug?: string | undefined;
}): {
  hrAvailable: boolean;
  objectives: HrOkrAlignmentObjective[];
  isPending: boolean;
} {
  const resolvedSlug = orgSlug ?? captureCurrentOrg() ?? '';
  const activeSlugRef = useRef(resolvedSlug);
  activeSlugRef.current = resolvedSlug;

  useEffect(() => {
    activeSlugRef.current = resolvedSlug;
  }, [resolvedSlug]);

  const liveSlug = readLiveOrgSlug();
  const sameOrgActive = !resolvedSlug || !liveSlug || liveSlug === resolvedSlug;

  const baseOptions = orpc.hr.okr.alignmentOptions.queryOptions({
    input: { includeArchived: false },
  });

  const query = useQuery<HrOkrAlignmentOptionsState>({
    queryKey: baseOptions.queryKey,
    enabled: enabled && sameOrgActive,
    retry: false,
    staleTime: 60_000,
    placeholderData: createOrgScopedKeepPreviousData(queryClient, resolvedSlug, () => readLiveOrgSlug()),
    queryFn: async (): Promise<HrOkrAlignmentOptionsState> => {
      const originOrg = resolvedSlug;
      const originLiveOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(queryClient);
      const assertSameOrgAndEpoch = () => {
        if (
          getCacheEpoch(queryClient) !== originEpoch ||
          !isSameProjectOrgContext(originLiveOrg) ||
          (originOrg !== '' && !isSameOrgContext(originOrg, activeSlugRef))
        ) {
          throw new Error('Stale org context');
        }
      };

      let raw: HrOkrAlignmentOptionsResult | HrOkrAlignmentOptionsState | undefined;
      try {
        // Partial vi.mock namespace proxies throw when reading omitted optional exports (#9331).
        let clientForOrgFn: ((s: string) => typeof apiModule.client) | undefined;
        try {
          clientForOrgFn = (apiModule as { clientForOrg?: (s: string) => typeof apiModule.client }).clientForOrg;
        } catch {
          clientForOrgFn = undefined;
        }
        if (originOrg && typeof clientForOrgFn === 'function') {
          raw = await clientForOrgFn(originOrg).hr.okr.alignmentOptions({ includeArchived: false });
        } else {
          let directClient: typeof apiModule.client | undefined;
          try {
            directClient = (apiModule as { client?: typeof apiModule.client }).client;
          } catch {
            directClient = undefined;
          }
          if (directClient) {
            raw = await directClient.hr.okr.alignmentOptions({ includeArchived: false });
          } else {
            raw = await orpc.hr.okr.alignmentOptions.call({ includeArchived: false });
          }
        }
      } catch (err) {
        assertSameOrgAndEpoch();
        if (isExpectedHrUnavailableError(err)) {
          raw = { available: false, objectives: [] };
        } else {
          throw err;
        }
      }

      assertSameOrgAndEpoch();

      const objectives = Array.isArray(raw?.objectives) ? raw.objectives : [];
      return {
        available: raw?.available === true,
        objectives,
      };
    },
  });

  return {
    hrAvailable: query.data?.available === true,
    objectives: query.data?.objectives ?? [],
    isPending: query.isPending,
  };
}

export function ProjectHrOkrBadge({
  alignment,
  testId,
  compact = false,
  className,
}: {
  alignment: ProjectGoalHrAlignment | null | undefined;
  testId?: string | undefined;
  compact?: boolean | undefined;
  className?: string | undefined;
}) {
  const t = useTranslations('projects');
  if (!alignment) return null;

  if (!alignment.accessible || !alignment.objectiveTitle) {
    return (
      <Badge
        variant="outline"
        className={cn('max-w-full gap-1 text-xs font-normal text-muted-foreground', className)}
        data-testid={testId}
      >
        <ProjectIcon name="target" className="size-3 shrink-0" />
        <span className={compact ? 'max-w-36 truncate' : 'max-w-48 truncate'}>
          {t('hrOkr.restrictedBadge')}
        </span>
      </Badge>
    );
  }

  const label = alignment.quarter
    ? `${alignment.quarter} · ${alignment.objectiveTitle}`
    : alignment.objectiveTitle;

  return (
    <Badge
      variant="outline"
      className={cn(
        'max-w-full gap-1 border-primary/35 bg-primary/5 text-xs font-medium text-foreground',
        className,
      )}
      data-testid={testId}
    >
      <ProjectIcon name="target" className="size-3 shrink-0 text-primary" />
      <span className={compact ? 'max-w-36 truncate' : 'max-w-48 truncate'}>{label}</span>
      {alignment.keyResultTitle &&
        (compact ? (
          <span className="sr-only">{` / ${alignment.keyResultTitle}`}</span>
        ) : (
          <span className="max-w-32 truncate font-normal text-muted-foreground">
            · {alignment.keyResultTitle}
          </span>
        ))}
      {alignment.keyResultProgressPct !== null && (
        <span className="shrink-0 tabular-nums text-muted-foreground">{alignment.keyResultProgressPct}%</span>
      )}
    </Badge>
  );
}

export interface ProjectHrOkrFieldProps {
  idPrefix?: string | undefined;
  orgSlug?: string | undefined;
  objectiveId: string;
  keyResultId: string;
  currentAlignment?: ProjectGoalHrAlignment | null | undefined;
  disabled?: boolean | undefined;
  enabled?: boolean | undefined;
  testIdPrefix?: string | undefined;
  onChange: (next: { objectiveId: string; keyResultId: string }) => void;
}

export function ProjectHrOkrField({
  idPrefix,
  orgSlug,
  objectiveId,
  keyResultId,
  currentAlignment = null,
  disabled = false,
  enabled = true,
  testIdPrefix = 'project-hr-okr',
  onChange,
}: ProjectHrOkrFieldProps) {
  const t = useTranslations('projects');
  const fallbackId = useId();
  const baseId = idPrefix ?? fallbackId;
  const objSelectId = `${baseId}-hr-okr-objective`;
  const krSelectId = `${baseId}-hr-okr-kr`;

  const { hrAvailable, objectives, isPending } = useHrOkrAlignmentOptions({
    enabled,
    orgSlug,
  });

  const hasCurrentLink = objectiveId !== '' || keyResultId !== '';

  if (isPending && !hasCurrentLink) {
    return null;
  }

  if (!hrAvailable) {
    if (!hasCurrentLink) {
      return null;
    }
    const existingLabel =
      currentAlignment?.accessible && currentAlignment.objectiveTitle
        ? (currentAlignment.quarter
            ? `${currentAlignment.quarter} · ${currentAlignment.objectiveTitle}`
            : currentAlignment.objectiveTitle)
        : t('hrOkr.restrictedBadge');
    return (
      <div
        className="space-y-2 rounded-lg border border-border bg-muted/25 p-3"
        data-testid={`${testIdPrefix}-field`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-semibold text-foreground">{t('hrOkr.sectionTitle')}</p>
            <p className="truncate text-xs text-foreground" data-testid={`${testIdPrefix}-unavailable-label`}>
              {existingLabel}
            </p>
            <p className="text-xs text-muted-foreground">{t('hrOkr.hrOffHint')}</p>
          </div>
          {!disabled && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 shrink-0 text-xs text-destructive sm:min-h-9"
              onClick={() => onChange({ objectiveId: '', keyResultId: '' })}
              data-testid={`${testIdPrefix}-unlink-btn`}
            >
              {t('hrOkr.unlinkBtn')}
            </Button>
          )}
        </div>
      </div>
    );
  }

  const selectedObjective = objectives.find((o) => o.id === objectiveId) ?? null;
  const showPreservedObjective =
    objectiveId !== '' && !objectives.some((o) => o.id === objectiveId);
  const showKrSelect =
    (selectedObjective !== null && selectedObjective.keyResults.length > 0) ||
    (objectiveId !== '' && keyResultId !== '');
  const showPreservedKr =
    keyResultId !== '' &&
    !(selectedObjective?.keyResults.some((kr) => kr.id === keyResultId) ?? false);

  return (
    <div
      className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-3"
      data-testid={`${testIdPrefix}-field`}
    >
      <div className="space-y-0.5">
        <p className="text-xs font-semibold text-foreground">{t('hrOkr.sectionTitle')}</p>
        <p className="text-xs text-muted-foreground">{t('hrOkr.sectionHint')}</p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={objSelectId} className="text-xs">
          {t('hrOkr.objectiveLabel')}
        </Label>
        <NativeSelect
          id={objSelectId}
          value={objectiveId}
          disabled={disabled}
          onChange={(e) => onChange({ objectiveId: e.target.value, keyResultId: '' })}
          className="w-full [&>select]:min-h-11"
          data-testid={`${testIdPrefix}-objective-select`}
        >
          <NativeSelectOption value="">{t('hrOkr.objectiveNone')}</NativeSelectOption>
          {showPreservedObjective && (
            <NativeSelectOption value={objectiveId}>
              {currentAlignment?.accessible && currentAlignment.objectiveTitle
                ? (currentAlignment.quarter
                    ? `${currentAlignment.quarter} · ${currentAlignment.objectiveTitle}`
                    : currentAlignment.objectiveTitle)
                : t('hrOkr.restrictedBadge')}
            </NativeSelectOption>
          )}
          {objectives.map((obj) => (
            <NativeSelectOption key={obj.id} value={obj.id}>
              {`${obj.quarter} · ${obj.title} (${obj.progressPct}%)`}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      {showKrSelect && (
        <div className="space-y-1.5">
          <Label htmlFor={krSelectId} className="text-xs">
            {t('hrOkr.krLabel')}
          </Label>
          <NativeSelect
            id={krSelectId}
            value={keyResultId}
            disabled={disabled}
            onChange={(e) => onChange({ objectiveId, keyResultId: e.target.value })}
            className="w-full [&>select]:min-h-11"
            data-testid={`${testIdPrefix}-kr-select`}
          >
            <NativeSelectOption value="">{t('hrOkr.krNone')}</NativeSelectOption>
            {showPreservedKr && (
              <NativeSelectOption value={keyResultId}>
                {currentAlignment?.accessible && currentAlignment.keyResultTitle
                  ? currentAlignment.keyResultTitle
                  : t('hrOkr.restrictedBadge')}
              </NativeSelectOption>
            )}
            {(selectedObjective?.keyResults ?? []).map((kr) => (
              <NativeSelectOption key={kr.id} value={kr.id}>
                {`${kr.title} (${kr.progressPct}%)`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
    </div>
  );
}
