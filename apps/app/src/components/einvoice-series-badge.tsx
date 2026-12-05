// SPDX-License-Identifier: AGPL-3.0-only
// Shared e-invoice series classification badge (#6466): renders Coded (CQT) / Non-coded / Cash register labels consistently across Settings and Sales Invoices.
import { useTranslations } from 'use-intl';
import type { EInvoiceSeriesKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { SERIES_KIND_VARIANTS, seriesKindOf } from '../lib/einvoice-connections.ts';

export function EInvoiceSeriesBadge({
  kind,
  symbol,
  className,
  dataTestId = 'einvoice-series-kind-badge',
}: {
  kind?: EInvoiceSeriesKind | null | undefined;
  symbol?: string | null | undefined;
  className?: string | undefined;
  dataTestId?: string | undefined;
}) {
  const t = useTranslations('einvoiceSeries.kinds');
  const resolved = kind ?? seriesKindOf(symbol);
  if (resolved === null) return null;
  return (
    <Badge
      variant={SERIES_KIND_VARIANTS[resolved]}
      {...(className ? { className } : {})}
      data-testid={dataTestId}
      data-series-kind={resolved}
    >
      {t(resolved)}
    </Badge>
  );
}
