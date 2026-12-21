// SPDX-License-Identifier: AGPL-3.0-only
// Global Mode v1 Slice 2 (#11156): graceful direct-URL guard for Vietnam-only statutory routes
// and concise Global Finance info note.
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useLocale } from 'use-intl';
import { isGlobalPack } from '@ludy/kernel-contract';
import { buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../lib/api.ts';
import { PageCanvas } from './ui.tsx';

export type VnOnlySection = 'finance' | 'hr';

export function VnOnlyRouteNotice({ slug, section }: { slug: string; section: VnOnlySection }) {
  const locale = useLocale();
  const isVi = locale.startsWith('vi');
  const title =
    section === 'finance'
      ? isVi
        ? 'Mục tuân thủ thuế Việt Nam không áp dụng cho tổ chức Quốc tế'
        : 'Vietnam statutory tax screen is not applicable to Global organizations'
      : isVi
        ? 'Hồ sơ BHXH & quyết toán thuế TNCN Việt Nam không áp dụng cho tổ chức Quốc tế'
        : 'Vietnam statutory payroll filings are not applicable to Global organizations';
  const body =
    section === 'finance'
      ? isVi
        ? 'Tài chính đa tiền tệ cốt lõi vẫn đang hoạt động đầy đủ cho tổ chức của bạn. Gói thuế địa phương sẽ được bổ sung theo từng quốc gia khi có nhu cầu.'
        : 'Core Multi-Currency Finance remains active for your organization. Local tax packs will be added per country on demand.'
      : isVi
        ? 'Các tính năng Nhân sự cốt lõi (Danh bạ, Nghỉ phép, Chấm công, Hợp đồng, Chi phí nhân viên, Mục tiêu) vẫn hoạt động đầy đủ cho tổ chức của bạn.'
        : 'Core People Ops (Directory, Leave, Attendance, Contracts, Expense Claims, and Goals) remain active for your organization.';
  const backLabel =
    section === 'finance'
      ? isVi
        ? 'Quay lại Tài chính'
        : 'Back to Finance'
      : isVi
        ? 'Quay lại Nhân sự'
        : 'Back to People Ops';

  return (
    <PageCanvas>
      <Card padding="md" className="mx-auto max-w-xl space-y-3" data-testid="vn-only-route-notice">
        <h1 className="text-base font-semibold text-foreground">{title}</h1>
        <p className="text-sm text-muted-foreground">{body}</p>
        <div className="pt-1">
          {section === 'finance' ? (
            <Link
              to="/$slug/accounting"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'min-h-11')}
            >
              {backLabel}
            </Link>
          ) : (
            <Link
              to="/$slug/hr/employees"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'min-h-11')}
            >
              {backLabel}
            </Link>
          )}
        </div>
      </Card>
    </PageCanvas>
  );
}

export function VnOnlyRouteGuard({ section, children }: { section: VnOnlySection; children: ReactNode }) {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const org = useQuery(orpc.org.get.queryOptions());
  if (org.data?.slug === slug && isGlobalPack(org.data)) {
    return <VnOnlyRouteNotice slug={slug} section={section} />;
  }
  return <>{children}</>;
}

export function GlobalFinanceInfoNote({ className }: { className?: string | undefined }) {
  const locale = useLocale();
  const isVi = locale.startsWith('vi');
  return (
    <div
      role="status"
      data-testid="global-finance-info-note"
      className={cn(
        'rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-sm text-muted-foreground',
        className,
      )}
    >
      {isVi
        ? 'Tài chính đa tiền tệ cốt lõi đang hoạt động. Các gói thuế địa phương sẽ được bổ sung theo từng quốc gia khi có nhu cầu.'
        : 'Core Multi-Currency Finance is active. Local tax packs will be added per country on demand.'}
    </div>
  );
}
