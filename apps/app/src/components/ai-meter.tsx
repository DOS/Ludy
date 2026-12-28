// SPDX-License-Identifier: AGPL-3.0-only
// The small meter wherever AI coworkers work (#2382, #13506): distinguishes an unhired domain AI coworker
// (e.g. Ly for finance/hr, Dy for crm, Uy for social/ads) from server-level AI being turned off, and otherwise
// shows where this org's monthly AI budget stands (percentages only, never amounts). The core never depends on it:
// books, approvals, and exports keep working with AI off, unhired, or out of budget.
import { useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { COWORKER_ROSTER, type AiMeter as AiMeterData } from '@ludy/kernel-contract';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { listCoworkers, type ChatCoworkerKey, type CoworkerListResponse } from '../lib/coworker-chat.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const TONE = { ok: 'text-muted-foreground', warn: 'text-warning', stop: 'text-destructive' } as const;
const BAR = { ok: 'bg-primary', warn: 'bg-warning', stop: 'bg-destructive' } as const;

export type AiMeterCoworkerDomain = 'finance' | 'hr' | 'sales' | 'marketing';

export interface ModuleCoworkerTarget {
  readonly coworkerKey: ChatCoworkerKey;
  readonly domain: AiMeterCoworkerDomain;
}

const MODULE_COWORKER_TARGETS: Readonly<Record<string, ModuleCoworkerTarget>> = {
  finance: { coworkerKey: 'finance', domain: 'finance' },
  hr: { coworkerKey: 'finance', domain: 'hr' },
  crm: { coworkerKey: 'sales', domain: 'sales' },
  conversations: { coworkerKey: 'sales', domain: 'sales' },
  social: { coworkerKey: 'marketing', domain: 'marketing' },
  ads: { coworkerKey: 'marketing', domain: 'marketing' },
};

export function resolveModuleCoworkerTarget(module: string | undefined): ModuleCoworkerTarget | null {
  if (!module || !Object.hasOwn(MODULE_COWORKER_TARGETS, module)) return null;
  return MODULE_COWORKER_TARGETS[module] ?? null;
}

export type AiMeterDisplayState =
  | { kind: 'hidden' }
  | { kind: 'unhired'; coworkerKey: ChatCoworkerKey; domain: AiMeterCoworkerDomain; name: string }
  | { kind: 'off' }
  | { kind: 'budget'; state: 'ok' | 'warn' | 'stop'; percent: number; resetAt: string };

export function resolveAiMeterDisplayState({
  meter,
  module,
  coworkers,
  coworkersPending = false,
}: {
  meter: AiMeterData | undefined;
  module?: string | undefined;
  coworkers: CoworkerListResponse | undefined;
  coworkersPending?: boolean | undefined;
}): AiMeterDisplayState {
  if (!meter) return { kind: 'hidden' };
  const target = resolveModuleCoworkerTarget(module);
  if (target) {
    if (coworkersPending && !coworkers) {
      return { kind: 'hidden' };
    }
    if (coworkers?.enabled === true) {
      const entitlement = coworkers.coworkers.find((item) => item.coworkerKey === target.coworkerKey);
      if (entitlement?.status !== 'active') {
        return {
          kind: 'unhired',
          coworkerKey: target.coworkerKey,
          domain: target.domain,
          name: COWORKER_ROSTER[target.coworkerKey],
        };
      }
    }
  }
  if (!meter.aiOn) return { kind: 'off' };
  if (meter.state === 'none' || meter.percent === null) return { kind: 'hidden' };
  return {
    kind: 'budget',
    state: meter.state,
    percent: meter.percent,
    resetAt: meter.resetAt,
  };
}

function slugFromPathname(pathname: string | undefined): string {
  if (!pathname) return '';
  const match = pathname.match(/^\/([^/]+)/);
  return match?.[1] ?? '';
}

// module: the module whose panel this is, so a budget or coworker entitlement for it counts ('finance' in Inbox,
// 'social' in composer, 'sign' in eSign).
export function AiMeter({ module, className, slug }: { module?: string; className?: string; slug?: string }) {
  const t = useTranslations('aiMeter');
  const f = useFormat();
  const router = useRouter({ warn: false }) as { state?: { location?: { pathname?: string } } } | undefined;
  const target = resolveModuleCoworkerTarget(module);
  const resolvedSlug = slug || slugFromPathname(router?.state?.location?.pathname) || getCurrentOrg() || '';

  const meter = useQuery({
    ...orpc.ai.meter.queryOptions({ input: module ? { module } : {} }),
    refetchInterval: 60_000,
    staleTime: 15_000,
  });

  // Reuse the org shell's cached `me.get` and coworker chat's `['coworker-chat', 'coworkers', orgId]` cache
  // only for modules backed by an add-on domain coworker (zero extra fetches on generic / Vy-only panels).
  const me = useQuery({
    ...orpc.me.get.queryOptions(),
    enabled: Boolean(target && resolvedSlug),
    staleTime: 60_000,
    retry: false,
  });
  const currentOrg = me.data?.orgs.find((o) => o.slug === resolvedSlug);
  const orgId = currentOrg?.orgId ?? '';
  const canManageCoworkers = currentOrg?.role === 'owner' || currentOrg?.role === 'admin';

  const coworkers = useQuery({
    queryKey: ['coworker-chat', 'coworkers', orgId],
    queryFn: ({ signal }) => listCoworkers({ orgId, orgSlug: resolvedSlug, signal }),
    enabled: Boolean(target && orgId),
    staleTime: 30_000,
    retry: false,
  });

  const display = resolveAiMeterDisplayState({
    meter: meter.data,
    module,
    coworkers: coworkers.data,
    coworkersPending: Boolean(target && resolvedSlug && (me.isPending || (!orgId && me.isFetching) || (orgId && coworkers.isPending))),
  });

  if (display.kind === 'hidden') return null;

  if (display.kind === 'unhired') {
    const linkClass = cn(
      'ml-1.5 inline-flex items-center whitespace-nowrap font-medium text-link underline underline-offset-4 hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm max-md:min-w-11',
      PHONE_TARGET,
    );
    return (
      <p
        className={cn('text-xs text-muted-foreground', className)}
        data-testid="ai-meter"
        data-state="unhired"
        data-coworker={display.coworkerKey}
      >
        <span>{t(`unhired.${display.domain}`, { name: display.name })}</span>
        {resolvedSlug && canManageCoworkers ? (
          router ? (
            <Link to="/$slug/agents" params={{ slug: resolvedSlug }} className={linkClass} data-testid="ai-meter-hire-link">
              {t('hireAction', { name: display.name })}
            </Link>
          ) : (
            <a href={`/${encodeURIComponent(resolvedSlug)}/agents`} className={linkClass} data-testid="ai-meter-hire-link">
              {t('hireAction', { name: display.name })}
            </a>
          )
        ) : null}
      </p>
    );
  }

  if (display.kind === 'off') {
    return (
      <p className={cn('text-xs text-muted-foreground', className)} data-testid="ai-meter" data-state="off">
        {t('off')}
      </p>
    );
  }

  const { state, percent, resetAt } = display;
  return (
    <div className={cn('space-y-1', className)} data-testid="ai-meter" data-state={state}>
      <div
        className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label={t(state, { percent: String(percent) })}
      >
        <div className={cn('h-full', BAR[state])} style={{ width: `${percent}%` }} />
      </div>
      <p className={cn('text-xs', TONE[state])}>
        {t(state, { percent: String(percent) })}
        {state !== 'ok' ? <span className="text-subtle-foreground"> {t('resets', { date: f.date(resetAt) })}</span> : null}
      </p>
    </div>
  );
}
