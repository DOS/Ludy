// SPDX-License-Identifier: AGPL-3.0-only
// Accessible live status banner for pre-save connector probes (#8835, PROBE-1).
// Displays localized Vietnamese/English diagnostic, round-trip latency, and optional sanitized account label.
import { useTranslations } from 'use-intl';
import type { ConnectorProbeResult } from '@ludy/kernel-contract';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage } from '../lib/api.ts';
import { ErrorText } from './ui.tsx';

export interface ConnectorProbeStatusProps {
  result: ConnectorProbeResult | undefined;
  error: unknown;
}

function bannerTone(result: ConnectorProbeResult): string {
  if (result.ok) {
    return 'border-positive/30 bg-positive/10 text-positive';
  }
  if (result.state === 'rate_limited' || result.state === 'unreachable') {
    return 'border-warning/30 bg-warning/10 text-warning';
  }
  return 'border-destructive/30 bg-destructive/10 text-destructive';
}

export function ConnectorProbeStatus({ result, error }: ConnectorProbeStatusProps) {
  const t = useTranslations('connectorProbe');
  const { locale } = useLocaleSetting();
  const detail = result ? (locale === 'vi' ? result.detailVi : result.detailEn) : null;

  return (
    <div aria-live="polite">
      {result && detail && (
        <div
          role={result.ok ? 'status' : 'alert'}
          data-testid="connector-probe-result"
          data-state={result.state}
          className={`mt-2 rounded-md border px-3 py-2 text-xs ${bannerTone(result)}`}
        >
          <p className="font-medium">{detail}</p>
          <p className="mt-0.5 text-muted-foreground">
            {t('latency', { ms: String(result.latencyMs) })}
            {result.meta?.accountLabel ? ` · ${t('accountLabel', { label: result.meta.accountLabel })}` : ''}
          </p>
        </div>
      )}
      {Boolean(error) && <ErrorText>{errorMessage(error)}</ErrorText>}
    </div>
  );
}
