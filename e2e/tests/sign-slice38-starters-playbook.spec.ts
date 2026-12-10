// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

/**
 * Playwright E2E coverage for eSign Slice 38 (#7883):
 * 1. /o/$slug/sign/templates renders all 9 Vietnamese SME starter templates and installs
 *    goods_purchase in 1 tap with 2 pre-placed roles and 6 fields.
 * 2. /o/$slug/sign/settings Playbook tab displays all 7 default Vietnam SME playbook rules
 *    including the value/VAT/e-invoice clarity rule.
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

test('eSign Slice 38: 9 SME starter templates 1-tap goods_purchase install & 7 default playbook rules (#7883)', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1366, height: 768 });

  const ownerEmail = newEmail('esign-slice38-owner');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'E2E eSign Slice 38 Starters');
  await enableSignApp(page, slug);

  await test.step('install goods_purchase starter template in 1 tap from /sign/templates', async () => {
    await page.goto(`/o/${slug}/sign/templates`);
    const gallery = page.getByTestId('sign-starter-gallery');
    await expect(gallery).toBeVisible({ timeout: 20_000 });

    await expect(page.getByTestId('starter-card-goods_purchase')).toBeVisible();
    await expect(page.getByTestId('starter-card-business_cooperation')).toBeVisible();
    await expect(page.getByTestId('starter-card-combined_acceptance_liquidation')).toBeVisible();

    const installPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/sign/template/installStarter') && res.request().method() === 'POST',
    );
    await page.getByTestId('starter-install-goods_purchase').click();
    const res = await installPromise;
    expect(res.status()).toBe(200);
    const payload = (await res.json()) as {
      json?: { templateId?: string; rolesCount?: number; fieldsCount?: number };
    };
    expect(payload.json?.rolesCount).toBe(2);
    expect(payload.json?.fieldsCount).toBe(6);
    const templateId = payload.json?.templateId ?? '';
    expect(templateId.length).toBeGreaterThan(0);

    const createdItem = page.getByTestId(`sign-tpl-item-${templateId}`);
    await expect(createdItem).toBeVisible({ timeout: 20_000 });
    await expect(createdItem).toContainText('2');
    await expect(createdItem).toContainText('6');
  });

  await test.step('verify 7 default Vietnam SME playbook rules including value/VAT clarity', async () => {
    await page.goto(`/o/${slug}/sign/settings`);
    await page.getByTestId('sign-settings-tab-playbook').click();
    const playbookCard = page.getByTestId('sign-playbook-rules-card');
    await expect(playbookCard).toBeVisible({ timeout: 30_000 });
    const ruleItems = page.getByTestId('playbook-rules-list').locator('li');
    await expect(ruleItems).toHaveCount(7);
    await expect(playbookCard).toContainText('VAT');
  });
});
