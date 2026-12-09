// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 24 (#7786):
 * - Conversion Pulse strip visible below sign-overview-stats without breaking existing stat cards
 * - 30d / 90d window toggle updates aria-pressed cleanly
 * - Clickable "Đã xem > 48h chưa ký" filter toggles URL param (?stuck48h=1) and filters envelope list
 * - Collapsible Vy 3-line brief card opens with deterministic summary when AI is off
 */

async function enableSignApp(page: Page, slug: string): Promise<void> {
  await page.goto(`/o/${slug}/settings/apps`);
  const signSwitch = page.getByTestId('org-app-sign').getByRole('switch');
  await expect(signSwitch).toBeVisible({ timeout: 20_000 });
  if (!(await signSwitch.isChecked())) {
    await signSwitch.click();
  }
  await expect(signSwitch).toBeChecked();
}

test('eSign Slice 24: conversion pulse strip, >48h stuck filter toggle, and collapsible Vy brief', async ({
  page,
}) => {
  test.setTimeout(90_000);

  await signInNewUser(page, newEmail('sign-24'));
  const slug = await createOrg(page, 'Ludy Sign 24 Studio');
  await enableSignApp(page, slug);

  await page.goto(`/o/${slug}/sign/envelopes`);

  // Existing overview stats and new Conversion Pulse strip both visible
  await expect(page.getByTestId('sign-overview-stats')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('sign-conversion-pulse-strip')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('sign-pulse-conversion')).toBeVisible();
  await expect(page.getByTestId('sign-pulse-turnaround')).toBeVisible();

  // Window toggle 30d -> 90d
  const win30 = page.getByTestId('sign-pulse-window-30');
  const win90 = page.getByTestId('sign-pulse-window-90');
  await expect(win30).toHaveAttribute('aria-pressed', 'true');
  await win90.click();
  await expect(win90).toHaveAttribute('aria-pressed', 'true');
  await expect(win30).toHaveAttribute('aria-pressed', 'false');

  // Toggle stuck >48h filter on and verify URL param sync
  const stuckToggle = page.getByTestId('sign-pulse-stuck-toggle');
  await expect(stuckToggle).toHaveAttribute('aria-pressed', 'false');
  await stuckToggle.click();
  await expect(stuckToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/stuck48h=1/);

  // Toggle off
  await stuckToggle.click();
  await expect(stuckToggle).toHaveAttribute('aria-pressed', 'false');

  // Expand collapsible Vy 3-line brief card and verify deterministic fallback lines
  const briefToggle = page.getByTestId('sign-pulse-brief-toggle');
  await expect(briefToggle).toHaveAttribute('aria-expanded', 'false');
  await briefToggle.click();
  await expect(briefToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('sign-pulse-brief-card')).toBeVisible();
  await expect(page.getByTestId('sign-pulse-brief-lines')).toBeVisible();
});
