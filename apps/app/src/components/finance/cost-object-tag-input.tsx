// SPDX-License-Identifier: AGPL-3.0-only
// Reusable optional Project/Contract/Department costing tag input and read-only badge (Wave 29-3, Refs #13188).
// Works with zero setup using freeform uppercase codes; when the Projects module is enabled,
// optionally offers an active Projects dropdown for convenience.
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { COST_OBJECT_KINDS, type CostObjectKind, type CostObjectTag } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../../lib/api.ts';
import {
  COST_OBJECT_CODE_MAX,
  deriveProjectCostCode,
  type CostObjectDraft,
  type CostObjectValidationError,
} from '../../lib/costing-project-pnl.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';

interface ActiveProjectOption {
  readonly id: string;
  readonly name: string;
}

function safeProjectsInstalled(): boolean {
  try {
    return installedModules().includes('projects');
  } catch {
    return false;
  }
}

export function useOptionalActiveProjects(enabled: boolean): readonly ActiveProjectOption[] {
  useModulesVersion();
  const projectsEnabled = enabled && safeProjectsInstalled();
  const query = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'], limit: 100 } }),
    enabled: projectsEnabled,
    staleTime: 60_000,
    retry: false,
  });
  if (!projectsEnabled || query.isError || !query.data?.projects) return [];
  return query.data.projects.map((p) => ({ id: p.id, name: p.name }));
}

export function CostObjectTagBadge({
  tag,
  className,
  testId,
}: {
  tag: CostObjectTag | null | undefined;
  className?: string | undefined;
  testId?: string | undefined;
}) {
  const t = useTranslations('costObject');
  if (!tag) return null;
  return (
    <Badge
      variant="outline"
      className={cn(
        'h-auto max-w-full min-w-0 whitespace-normal font-mono text-xs [overflow-wrap:anywhere]',
        className,
      )}
      data-testid={testId ?? 'cost-object-badge'}
    >
      {t(`kinds.${tag.kind}`)}: {tag.code.trim().toUpperCase()}
    </Badge>
  );
}

export function CostObjectTagInput({
  value,
  onChange,
  projects = [],
  idPrefix,
  testIdPrefix = 'cost-object',
  label,
  noneLabel,
  disabled = false,
  error = null,
  className,
}: {
  value: CostObjectDraft;
  onChange: (next: CostObjectDraft) => void;
  projects?: readonly ActiveProjectOption[] | undefined;
  idPrefix: string;
  testIdPrefix?: string | undefined;
  label?: string | undefined;
  noneLabel?: string | undefined;
  disabled?: boolean | undefined;
  error?: CostObjectValidationError | null | undefined;
  className?: string | undefined;
}) {
  const t = useTranslations('costObject');
  const kindId = `${idPrefix}-kind`;
  const codeId = `${idPrefix}-code`;
  const projectId = `${idPrefix}-project`;
  const errId = `${idPrefix}-err`;
  const showProjectsPicker = value.kind === 'project' && projects.length > 0;
  const resolvedError = error ? t(`errors.${error}`) : null;

  return (
    <div className={cn('space-y-1.5 min-w-0', className)}>
      <div
        className={cn(
          'grid gap-2 min-w-0',
          value.kind === ''
            ? 'sm:grid-cols-1'
            : showProjectsPicker
              ? 'sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_minmax(0,1fr)]'
              : 'sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]',
        )}
      >
        <label htmlFor={kindId} className="block min-w-0 text-xs">
          {label ? <span className="mb-1 block text-subtle-foreground">{label}</span> : null}
          <NativeSelect
            id={kindId}
            aria-label={label ?? t('label')}
            className="w-full min-h-11 md:min-h-8 pointer-coarse:min-h-11 [&_select]:min-h-11 md:[&_select]:min-h-8 pointer-coarse:[&_select]:min-h-11"
            value={value.kind}
            disabled={disabled}
            data-testid={`${testIdPrefix}-kind`}
            onChange={(e) => {
              const nextKind = e.target.value as CostObjectKind | '';
              if (nextKind === '') {
                onChange({ kind: '', code: '', id: null });
              } else {
                onChange({
                  kind: nextKind,
                  code: value.code,
                  id: nextKind === 'project' ? value.id : null,
                });
              }
            }}
          >
            <NativeSelectOption value="">{noneLabel ?? t('none')}</NativeSelectOption>
            {COST_OBJECT_KINDS.map((k) => (
              <NativeSelectOption key={k} value={k}>
                {t(`kinds.${k}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>

        {showProjectsPicker && (
          <label htmlFor={projectId} className="block min-w-0 text-xs">
            {label ? <span className="mb-1 block text-subtle-foreground">{t('activeProjectOptional')}</span> : null}
            <NativeSelect
              id={projectId}
              aria-label={t('activeProjectOptional')}
              className="w-full min-h-11 md:min-h-8 pointer-coarse:min-h-11 [&_select]:min-h-11 md:[&_select]:min-h-8 pointer-coarse:[&_select]:min-h-11"
              value={value.id ?? ''}
              disabled={disabled}
              data-testid={`${testIdPrefix}-project`}
              onChange={(e) => {
                const pickedId = e.target.value;
                if (!pickedId) {
                  onChange({ ...value, id: null });
                  return;
                }
                const found = projects.find((p) => p.id === pickedId);
                onChange({
                  kind: 'project',
                  id: pickedId,
                  code: found ? deriveProjectCostCode(found.name, found.id) : value.code,
                });
              }}
            >
              <NativeSelectOption value="">{t('projectPickerPlaceholder')}</NativeSelectOption>
              {projects.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        )}

        {value.kind !== '' && (
          <label htmlFor={codeId} className="block min-w-0 text-xs">
            {label ? <span className="mb-1 block text-subtle-foreground">{t('codeLabel')}</span> : null}
            <Input
              id={codeId}
              aria-label={t('codeLabel')}
              maxLength={COST_OBJECT_CODE_MAX}
              placeholder={t(`codePlaceholder.${value.kind}`)}
              value={value.code}
              disabled={disabled}
              aria-invalid={Boolean(resolvedError) || undefined}
              aria-describedby={resolvedError ? errId : undefined}
              className="w-full min-h-11 font-mono md:min-h-8 pointer-coarse:min-h-11"
              data-testid={`${testIdPrefix}-code`}
              onChange={(e) => {
                const nextRaw = e.target.value;
                const matchedProject = value.id ? projects.find((p) => p.id === value.id) : undefined;
                const keepId =
                  matchedProject !== undefined &&
                  nextRaw.trim().toUpperCase() === deriveProjectCostCode(matchedProject.name, matchedProject.id);
                onChange({
                  kind: value.kind,
                  code: nextRaw,
                  id: keepId ? value.id : null,
                });
              }}
              onBlur={() => {
                const upper = value.code.trim().toUpperCase();
                if (upper !== value.code) {
                  onChange({ ...value, code: upper });
                }
              }}
            />
          </label>
        )}
      </div>

      {resolvedError && (
        <p
          id={errId}
          role="alert"
          className="text-xs text-destructive"
          data-testid={`${testIdPrefix}-error`}
        >
          {resolvedError}
        </p>
      )}
    </div>
  );
}
