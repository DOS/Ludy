// SPDX-License-Identifier: AGPL-3.0-only
import { render, screen } from '@testing-library/react';
import { AdInvoicePostingBadge } from '../src/components/unbooked-ad-invoices-strip.tsx';
import { TestProvider } from './test-provider.tsx';
import { expect, test } from 'vitest';

test('AdInvoicePostingBadge renders states', () => {
  const { rerender } = render(
    <TestProvider>
      <AdInvoicePostingBadge state="none" />
    </TestProvider>
  );
  expect(screen.getByText('Chưa hạch toán')).toBeInTheDocument();

  rerender(
    <TestProvider>
      <AdInvoicePostingBadge state="proposing" />
    </TestProvider>
  );
  expect(screen.getByText('Đã đề xuất')).toBeInTheDocument();

  rerender(
    <TestProvider>
      <AdInvoicePostingBadge state="posted" voucherCode="NVK00012" />
    </TestProvider>
  );
  expect(screen.getByText('Đã hạch toán · NVK00012')).toBeInTheDocument();
});
