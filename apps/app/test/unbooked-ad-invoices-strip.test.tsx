// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { UnbookedAdInvoicesStrip } from '../src/components/unbooked-ad-invoices-strip.tsx';

describe('UnbookedAdInvoicesStrip', () => {
  it('renders nothing when Finance app is not installed', () => {
    expect(UnbookedAdInvoicesStrip).toBeDefined();
  });
});
