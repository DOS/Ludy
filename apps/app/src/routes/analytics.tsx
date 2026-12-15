// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 1 shell route placeholder (#9060, docs/plan/analytics-v1.md).
// Full Overview, Funnels & Retention, Sources, and Saved Views UI ships in subsequent Wave 1 slices.
import { useTranslations } from 'use-intl';
import { PageHeader } from '../components/ui.tsx';

export function AnalyticsPage() {
  const t = useTranslations('nav');
  return (
    <div className="mx-auto max-w-4xl space-y-4 p-6">
      <PageHeader title={t('analytics')} />
    </div>
  );
}
