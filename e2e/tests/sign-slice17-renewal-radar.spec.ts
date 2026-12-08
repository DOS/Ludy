// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 17 (DOS/Ludy #7489):
 * Calm minimal Renewal, Obligation & VietQR Deposit Radar tab, 3-line brief strip with AI-off
 * AiActionButton gating, inline filter pills, unmounted empty table preservation, and 375x812 mobile parity.
 */

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

test.describe('eSign Slice 17: Minimal Renewal, Obligation & VietQR Deposit Radar (#7489)', () => {
  test('renders calm 3-line brief strip, AI-off Vy button, filter pills, and unmounted empty radar list on desktop and mobile', async ({
    page,
  }) => {
    await signInNewUser(page, newEmail('sign17-radar'));
    const slug = await createOrg(page, 'Sign 17 Radar Org');

    await page.goto(`/o/${slug}/sign/envelopes`);
    await expect(page.getByTestId('sign-tab-renewals')).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('sign-tab-renewals').click();

    // Compact top 3-line brief strip shows calm deterministic status and AI-off gated Vy button.
    const briefCard = page.getByTestId('sign-renewal-brief-card');
    await expect(briefCard).toBeVisible();
    await expect(briefCard).toContainText('Mọi hợp đồng và khoản cọc đều ổn định.');

    const vyBtn = page.getByTestId('sign-renewal-brief-vy-btn');
    await expect(vyBtn).toBeVisible();
    await expect(vyBtn).toHaveAttribute('aria-disabled', 'true');

    // Inline filter pills work cleanly and empty table stays unmounted (slice7b1 compatibility).
    const filters = page.getByTestId('sign-radar-filters');
    await expect(filters).toBeVisible();
    await expect(page.getByTestId('sign-renewals-list')).toHaveCount(0);

    for (const key of ['expiring', 'obligations', 'deposits', 'all'] as const) {
      const pill = page.getByTestId(`sign-radar-filter-${key}`);
      await expect(pill).toBeVisible();
      await pill.click();
      await expect(pill).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('sign-renewals-list')).toHaveCount(0);
    }

    // Mobile 375x812 parity: zero horizontal overflow and >= 44px tap targets on filter pills.
    await page.setViewportSize({ width: 375, height: 812 });
    await assertNoHorizontalOverflow(page);
    const mobilePillBox = await page.getByTestId('sign-radar-filter-all').boundingBox();
    expect(mobilePillBox).not.toBeNull();
    expect(mobilePillBox!.height).toBeGreaterThanOrEqual(44);
  });
});
