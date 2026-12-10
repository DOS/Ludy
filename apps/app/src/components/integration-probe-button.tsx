// SPDX-License-Identifier: AGPL-3.0-only
// Stateless 1-click "Test connection" button before Save (Wave 66c, Refs #7990, #7895).
// Uses gcTime: 0 so candidate credentials never linger in React Query cache.
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { IntegrationProbeInput, IntegrationProbeResult } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

export interface IntegrationProbeButtonProps {
  disabled?: boolean | undefined;
  size?: 'sm' | 'default' | 'lg' | undefined;
  className?: string | undefined;
  buildInput: () => IntegrationProbeInput | null;
}

function outcomeSummary(t: ReturnType<typeof useTranslations<'integrationProbe'>>, result: IntegrationProbeResult): string {
  if (result.status !== 'OK') {
    return t(`status.${result.status}`);
  }
  if (typeof result.summary?.templatesCount === 'number') {
    return t('okTemplates', { count: String(result.summary.templatesCount) });
  }
  if (typeof result.summary?.accountsCount === 'number') {
    return t('okAccounts', { count: String(result.summary.accountsCount) });
  }
  if (result.summary?.companyMatched) {
    return t('okCompany');
  }
  return t('ok');
}

export function IntegrationProbeButton({ disabled, size = 'sm', className, buildInput }: IntegrationProbeButtonProps) {
  const t = useTranslations('integrationProbe');
  const probe = useMutation({
    ...orpc.integrationProbes.test.mutationOptions(),
    gcTime: 0,
  });

  const handleProbe = () => {
    const payload = buildInput();
    if (!payload) return;
    probe.mutate(payload);
  };

  return (
    <div className="flex flex-col gap-1">
      <Button
        type="button"
        variant="outline"
        size={size}
        className={className}
        loading={probe.isPending}
        disabled={disabled || probe.isPending}
        onClick={handleProbe}
      >
        {probe.isPending ? t('testing') : t('button')}
      </Button>
      <div role="status" aria-live="polite">
        {probe.data && (
          <p
            data-testid="integration-probe-result"
            className={probe.data.status === 'OK' ? 'text-xs text-positive' : 'text-xs text-destructive'}
          >
            {outcomeSummary(t, probe.data)}
          </p>
        )}
        {probe.error && <ErrorText>{errorMessage(probe.error)}</ErrorText>}
      </div>
    </div>
  );
}
